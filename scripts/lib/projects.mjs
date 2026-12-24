// Every project at once: which local folder each remote key belongs to on this
// machine, and pulling all of them, not just the one Claude was opened in.

import { promises as fs, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import os from 'node:os';
import { claudeDir, classify, encodeCwd, isExcluded, listLocal, loadState, projectDirFor, repoKey, SESSION_FILE, syncProject } from './core.mjs';

const DAY = 86400000;
// Unattended downloads stop before the disk gets this full.
const MIN_FREE_BYTES = 3 * 1024 ** 3;

// ---------- folders used on this machine ----------

const isDirectory = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const mtimeOf = (path) => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

// Claude Code's own list of the folders it was opened in.
function registeredCwds() {
  const dir = process.env.CLAUDE_CONFIG_DIR || os.homedir();
  try {
    return Object.keys(JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf8')).projects || {});
  } catch {
    return [];
  }
}

// The working directory a transcript folder stands for, read from its
// transcripts. A transcript also records directories from other machines and
// from every `cd`, so only one that encodes to this very folder counts.
async function cwdFromTranscripts(projectDir) {
  const wanted = basename(projectDir).toLowerCase();
  const names = (await fs.readdir(projectDir).catch(() => [])).filter((n) => SESSION_FILE.test(n));
  names.sort((a, b) => mtimeOf(join(projectDir, b)) - mtimeOf(join(projectDir, a)));
  for (const name of names.slice(0, 5)) {
    let handle;
    try {
      handle = await fs.open(join(projectDir, name), 'r');
      const { size } = await handle.stat();
      const length = Math.min(size, 256 * 1024);
      for (const start of new Set([0, size - length])) {
        const buf = Buffer.alloc(length);
        await handle.read(buf, 0, length, start);
        for (const [, raw] of buf.toString('utf8').matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)) {
          const cwd = JSON.parse(raw);
          if (encodeCwd(cwd).toLowerCase() === wanted) return cwd;
        }
      }
    } catch {
    } finally {
      await handle?.close();
    }
  }
  return null;
}

// -> [{ cwd, projectDir }], only folders that still exist.
export async function knownFolders(config) {
  const out = new Map();
  const add = (cwd) => {
    const full = resolve(cwd);
    const projectDir = projectDirFor(full);
    const id = projectDir.toLowerCase();
    if (!out.has(id) && isDirectory(full)) out.set(id, { cwd: full, projectDir });
  };
  for (const cwd of [...Object.keys(config.keys || {}), ...registeredCwds()]) add(cwd);
  const root = join(claudeDir(), 'projects');
  for (const entry of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || out.has(join(root, entry.name).toLowerCase())) continue;
    const cwd = await cwdFromTranscripts(join(root, entry.name));
    if (cwd) add(cwd);
  }
  return [...out.values()];
}

// -> Map key -> folders, best destination first. The same repository can be
// open in several folders (root, subfolder, worktree, temporary clone).
export async function foldersByKey(config) {
  const pinned = new Set(Object.keys(config.keys || {}).map((p) => projectDirFor(p).toLowerCase()));
  const temp = resolve(os.tmpdir()).toLowerCase();
  const out = new Map();
  for (const folder of await knownFolders(config)) {
    const key = repoKey(folder.cwd, config);
    const rank = [
      pinned.has(folder.projectDir.toLowerCase()) ? 1 : 0,
      folder.cwd.toLowerCase().startsWith(temp) ? 0 : 1,
      isDirectory(join(folder.cwd, '.git')) ? 1 : 0, // a file in worktrees, absent in subfolders
      mtimeOf(folder.projectDir),
    ];
    if (!out.has(key)) out.set(key, []);
    out.get(key).push({ ...folder, rank });
  }
  for (const list of out.values()) {
    list.sort((a, b) => {
      const i = a.rank.findIndex((v, n) => v !== b.rank[n]);
      return i < 0 ? 0 : b.rank[i] - a.rank[i];
    });
  }
  return out;
}

// ---------- the remote, all keys ----------

// -> Map key -> Map session id -> listing entry
export async function listEverything(backend, config) {
  const prefix = config.prefix ? `${config.prefix}/` : '';
  const out = new Map();
  for (const obj of await backend.list(prefix)) {
    const path = obj.key.slice(prefix.length);
    const cut = path.lastIndexOf('/');
    if (cut < 0 || path.includes('/.seg/') || !path.endsWith('.json')) continue;
    const [key, sid] = [path.slice(0, cut), path.slice(cut + 1, -5).toLowerCase()];
    if (!SESSION_FILE.test(`${sid}.jsonl`) || isExcluded(key, config.exclude)) continue;
    if (!out.has(key)) out.set(key, new Map());
    out.get(key).set(sid, obj);
  }
  return out;
}

const newest = (remote) => Math.max(...[...remote.values()].map((o) => o.lastModified.getTime()));

// One entry per remote key, most recently used first. `targets` says which
// folder each session goes to: the one that already has it, else the best one.
export async function planEverywhere({ backend, config, all = false, now = Date.now() }) {
  const [remote, folders] = await Promise.all([listEverything(backend, config), foldersByKey(config)]);
  const maxAge = all || !config.maxAgeDays ? Infinity : config.maxAgeDays * DAY;
  const plan = [];
  for (const [key, sessions] of remote) {
    const candidates = folders.get(key) || [];
    const item = { key, sessions, folder: candidates[0] || null, targets: [], upToDate: 0, toPull: 0, old: 0 };
    const holder = new Map();
    for (const folder of candidates) {
      for (const [sid, file] of await listLocal(folder.projectDir)) {
        if (!holder.has(sid) || holder.get(sid).file.size < file.size) holder.set(sid, { folder, file });
      }
    }
    const saved = await loadState(key);
    const groups = new Map();
    for (const [sid, obj] of sessions) {
      const held = holder.get(sid);
      const state = classify(held?.file, obj, saved[sid]);
      if (state === 'in-sync' || state === 'local-ahead') item.upToDate++;
      else if (!held && now - obj.lastModified.getTime() > maxAge) item.old++;
      else {
        item.toPull++;
        const folder = held?.folder || item.folder;
        if (!folder) continue;
        if (!groups.has(folder)) groups.set(folder, new Set());
        groups.get(folder).add(sid);
      }
    }
    item.targets = [...groups].map(([folder, sids]) => ({ folder, sids }));
    plan.push(item);
  }
  return plan.sort((a, b) => newest(b.sessions) - newest(a.sessions));
}

export async function lowOnDisk(minFree = MIN_FREE_BYTES) {
  if (!fs.statfs) return false; // Node < 18.15
  try {
    const st = await fs.statfs(claudeDir());
    return st.bavail * st.bsize < minFree;
  } catch {
    return false;
  }
}

export async function pullEverywhere({ backend, config, all = false, deadline, skipKey, minFree }) {
  const total = { pulled: [], pushed: [], forked: [], errors: [], unchanged: 0, skippedOld: 0, deferred: 0, bytesUp: 0, bytesDown: 0, homeless: [], lowDisk: false };
  const shouldStop = async () => (total.lowDisk ||= await lowOnDisk(minFree));
  for (const item of await planEverywhere({ backend, config, all })) {
    if (item.key === skipKey) continue;
    total.skippedOld += item.old;
    total.unchanged += item.upToDate;
    if (!item.folder) {
      total.homeless.push({ key: item.key, sessions: item.sessions.size });
      continue;
    }
    for (const { folder, sids } of item.targets) {
      // A session changed on both machines is left for when its project is
      // opened: splitting it in two is not something to do unattended.
      const r = await syncProject({ backend, config, projectDir: folder.projectDir, key: item.key, mode: 'pull', sids, remote: item.sessions, all: true, fork: false, deadline, shouldStop });
      for (const k of ['pulled', 'errors']) total[k].push(...r[k]);
      for (const k of ['unchanged', 'deferred', 'bytesDown']) total[k] += r[k];
    }
  }
  return total;
}

