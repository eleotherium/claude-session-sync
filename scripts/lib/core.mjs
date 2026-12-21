// session-sync core: where things live, how a working directory maps to a
// machine-independent key, and the per-session sync algorithm.

import { promises as fs, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { basename, dirname, join, resolve } from 'node:path';
import os from 'node:os';
import { S3Backend } from './s3.mjs';
import { DirBackend } from './dir.mjs';

export const SESSION_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
const DAY = 86400000;

// ---------- locations ----------

export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(os.homedir(), '.claude');
export const homeDir = () => process.env.SESSION_SYNC_HOME || join(claudeDir(), 'session-sync');
export const configPath = () => join(homeDir(), 'config.json');

// Claude Code stores transcripts in <claude dir>/projects/<cwd with every
// non-alphanumeric character turned into "-">. Hooks get the exact folder from
// `transcript_path`; this is the fallback for plain CLI use.
export const encodeCwd = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
export const projectDirFor = (cwd) => join(claudeDir(), 'projects', encodeCwd(resolve(cwd)));

export const machineName = (config) => {
  if (config?.machine) return config.machine;
  let user = 'user';
  try {
    user = os.userInfo().username;
  } catch {}
  return `${os.hostname()}-${user}`;
};

// ---------- config ----------

export function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(readFileSync(configPath(), 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`cannot read ${configPath()}: ${e.message}`);
  }
  const env = process.env;
  const s3 = { ...(file.s3 || {}) };
  if (env.SESSION_SYNC_ENDPOINT) s3.endpoint = env.SESSION_SYNC_ENDPOINT;
  if (env.SESSION_SYNC_BUCKET) s3.bucket = env.SESSION_SYNC_BUCKET;
  if (env.SESSION_SYNC_REGION) s3.region = env.SESSION_SYNC_REGION;
  if (env.SESSION_SYNC_ACCESS_KEY_ID) s3.accessKeyId = env.SESSION_SYNC_ACCESS_KEY_ID;
  if (env.SESSION_SYNC_SECRET_ACCESS_KEY) s3.secretAccessKey = env.SESSION_SYNC_SECRET_ACCESS_KEY;
  const dir = { ...(file.dir || {}) };
  if (env.SESSION_SYNC_DIR) dir.path = env.SESSION_SYNC_DIR;
  const backend = env.SESSION_SYNC_BACKEND || file.backend || (dir.path ? 'dir' : s3.endpoint ? 's3' : null);
  if (!backend) return null;
  return {
    backend,
    s3,
    dir,
    prefix: (env.SESSION_SYNC_PREFIX ?? file.prefix ?? 'sessions').replace(/^\/+|\/+$/g, ''),
    maxAgeDays: Number(env.SESSION_SYNC_MAX_AGE_DAYS ?? file.maxAgeDays ?? 30),
    machine: file.machine,
    keys: file.keys || {},
    exclude: file.exclude || [],
    hooks: { pullOnStart: true, pushOnStop: true, midTurnSeconds: 60, ...(file.hooks || {}) },
  };
}

export function makeBackend(config) {
  if (config.backend === 'dir') return new DirBackend(config.dir);
  if (config.backend === 's3') return new S3Backend(config.s3);
  throw new Error(`unknown backend "${config.backend}" (use "s3" or "dir")`);
}

// ---------- repository key ----------

const cleanKey = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9._/-]/g, '-')
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/');

// "https://github.com/Owner/Repo.git", "git@github.com:Owner/Repo.git" and
// "ssh://git@github.com:22/Owner/Repo" all become "github.com/owner/repo".
// Credentials embedded in the URL never make it into the key.
export function normalizeRemote(url) {
  const s = (url || '').trim();
  if (!s) return null;
  let host;
  let path;
  const scp = s.match(/^(?:[^@/\\]+@)?([^:/\\]+):(?!\/\/)(.+)$/);
  if (scp && scp[1].length > 1) {
    [, host, path] = scp; // length > 1: "C:\repo" is a local path, not a host
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol === 'file:') return null;
      host = u.hostname;
      path = decodeURIComponent(u.pathname);
    } catch {
      return null;
    }
  } else {
    return null;
  }
  path = path.replace(/\\/g, '/').replace(/\/+$/, '').replace(/\.git$/i, '');
  const key = cleanKey(`${host}/${path}`);
  return key.includes('/') ? key : null;
}

function git(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

const samePath = (a, b) => {
  const [x, y] = [resolve(a), resolve(b)];
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

// The key identifies "the same project" on every machine, whatever its path.
export function repoKey(cwd, config = {}) {
  for (const [path, key] of Object.entries(config.keys || {})) {
    if (samePath(path, cwd)) return cleanKey(key);
  }
  let remote = git(cwd, ['config', '--get', 'remote.origin.url']);
  if (!remote) {
    const first = git(cwd, ['remote']).split(/\r?\n/)[0];
    if (first) remote = git(cwd, ['config', '--get', `remote.${first}.url`]);
  }
  const key = normalizeRemote(remote);
  if (key) return key;
  if (samePath(cwd, os.homedir())) return '_home';
  return cleanKey(`_local/${basename(resolve(cwd)) || 'root'}`);
}

export function isExcluded(key, patterns = []) {
  return patterns.some((p) => {
    const re = new RegExp('^' + p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
    return re.test(key);
  });
}

// ---------- small file helpers ----------

async function writeAtomic(file, data) {
  await fs.mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, data);
  try {
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// A transcript is append-only JSONL. Never ship a half-written last line.
function trimToLastNewline(buf) {
  const i = buf.lastIndexOf(0x0a);
  return i === buf.length - 1 ? buf : buf.subarray(0, i + 1);
}

const isPrefix = (short, long) => short.length <= long.length && short.equals(long.subarray(0, short.length));

export async function log(message) {
  try {
    const file = join(homeDir(), 'sync.log');
    await fs.mkdir(homeDir(), { recursive: true });
    try {
      if ((await fs.stat(file)).size > 1024 * 1024) await fs.rename(file, file + '.1');
    } catch {}
    await fs.appendFile(file, `${new Date().toISOString()} ${message}\n`);
  } catch {}
}

// ---------- sync state (what was identical on both sides, last time) ----------

const stateFile = (key) => join(homeDir(), 'state', `${sha256(key).slice(0, 16)}.json`);

export async function loadState(key) {
  try {
    return JSON.parse(await fs.readFile(stateFile(key), 'utf8')).sessions || {};
  } catch {
    return {};
  }
}

// Other sessions may be syncing the same project: merge only what we touched.
export async function saveState(key, touched) {
  if (!Object.keys(touched).length) return;
  const current = await loadState(key);
  await writeAtomic(stateFile(key), JSON.stringify({ key, sessions: { ...current, ...touched } }, null, 1));
}

// ---------- locks (one push per session at a time) ----------

export async function withLock(name, fn) {
  const dir = join(homeDir(), 'locks');
  const file = join(dir, `${name}.lock`);
  const again = join(dir, `${name}.again`);
  await fs.mkdir(dir, { recursive: true });
  try {
    const st = await fs.stat(file);
    if (Date.now() - st.mtimeMs > 10 * 60000) await fs.rm(file, { force: true }); // stale
  } catch {}
  let handle;
  try {
    handle = await fs.open(file, 'wx');
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    await fs.writeFile(again, ''); // tell the holder to go one more round
    return { busy: true };
  }
  try {
    let result;
    let rounds = 0;
    do {
      await fs.rm(again, { force: true });
      result = await fn();
    } while (existsSync(again) && ++rounds < 5);
    return result;
  } finally {
    await handle.close();
    await fs.rm(file, { force: true });
  }
}

// ---------- the sync itself ----------

const remoteKeyFor = (config, key, sid) => `${config.prefix}/${key}/${sid}.jsonl.gz`;

async function listLocal(projectDir) {
  const out = new Map();
  let names = [];
  try {
    names = await fs.readdir(projectDir);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  for (const name of names) {
    if (!SESSION_FILE.test(name)) continue;
    const st = await fs.stat(join(projectDir, name));
    out.set(name.slice(0, -6).toLowerCase(), { size: st.size, mtime: st.mtime });
  }
  return out;
}

async function listRemote(backend, config, key) {
  const prefix = `${config.prefix}/${key}/`;
  const out = new Map();
  for (const obj of await backend.list(prefix)) {
    const name = obj.key.slice(prefix.length);
    if (!name.endsWith('.jsonl.gz') || name.includes('/')) continue;
    const sid = name.slice(0, -9);
    if (SESSION_FILE.test(`${sid}.jsonl`)) out.set(sid.toLowerCase(), obj);
  }
  return out;
}

// What would happen to each session, using only listings and saved state.
export function classify(local, remote, saved) {
  if (local && !remote) return 'local-only';
  if (!local && remote) return 'remote-only';
  if (!saved) return 'unknown';
  const localSame = saved.size === local.size;
  const remoteSame = saved.etag === remote.etag;
  if (localSame && remoteSame) return 'in-sync';
  if (remoteSame) return 'local-ahead';
  if (localSame) return 'remote-ahead';
  return 'both-changed';
}

/**
 * Sync one project folder with its remote key.
 *
 * mode: "pull" (remote -> local), "push" (local -> remote) or "sync" (both).
 * only: restrict to one session id (used by the Stop hook).
 * Returns { pulled, pushed, forked, skippedOld, errors } with session ids.
 */
export async function syncProject({ backend, config, projectDir, key, mode = 'sync', only, all = false, deadline, now = Date.now() }) {
  const result = { key, pulled: [], pushed: [], forked: [], unchanged: 0, skippedOld: 0, deferred: 0, errors: [] };
  const canPull = mode !== 'push';
  const canPush = mode !== 'pull';
  const maxAge = all || !config.maxAgeDays ? Infinity : config.maxAgeDays * DAY;
  const fresh = (date) => now - date.getTime() <= maxAge;

  const [local, remote, saved] = await Promise.all([listLocal(projectDir), listRemote(backend, config, key), loadState(key)]);
  const ids = only ? [only.toLowerCase()] : [...new Set([...local.keys(), ...remote.keys()])];
  const touched = {};
  const file = (sid) => join(projectDir, `${sid}.jsonl`);

  const readLocal = async (sid) => trimToLastNewline(await fs.readFile(file(sid)));
  const fetchRemote = async (sid) => {
    const gz = await backend.get(remoteKeyFor(config, key, sid));
    if (!gz) throw new Error('remote object disappeared');
    return gunzipSync(gz);
  };
  const upload = async (sid, content) => {
    const { etag } = await backend.put(remoteKeyFor(config, key, sid), gzipSync(content, { level: 6 }), 'application/gzip');
    touched[sid] = { size: content.length, sha: sha256(content), etag, at: new Date(now).toISOString() };
  };
  const install = async (sid, content, etag) => {
    await writeAtomic(file(sid), content);
    // "arrived": this content came from elsewhere and has not been resumed here yet.
    touched[sid] = { size: content.length, sha: sha256(content), etag, at: new Date(now).toISOString(), arrived: true };
  };
  const backup = async (sid, content) => {
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    await writeAtomic(join(homeDir(), 'backups', `${sid}.${stamp}.jsonl.gz`), gzipSync(content));
  };

  for (const sid of ids) {
    if (deadline && Date.now() > deadline) {
      result.deferred++;
      continue;
    }
    const L = local.get(sid);
    const R = remote.get(sid);
    const S = saved[sid];
    try {
      if (!L && !R) continue;

      if (!R) {
        if (!canPush) continue;
        if (!only && !fresh(L.mtime)) {
          result.skippedOld++;
          continue;
        }
        const content = await readLocal(sid);
        if (!content.length) continue;
        await upload(sid, content);
        result.pushed.push(sid);
        continue;
      }

      if (!L) {
        if (!canPull) continue;
        if (!only && !fresh(R.lastModified)) {
          result.skippedOld++;
          continue;
        }
        await install(sid, await fetchRemote(sid), R.etag);
        result.pulled.push(sid);
        continue;
      }

      const state = classify(L, R, S);
      if (state === 'in-sync') {
        result.unchanged++;
        continue;
      }

      if (state === 'local-ahead') {
        if (!canPush) continue;
        const content = await readLocal(sid);
        if (content.length === S.size) {
          result.unchanged++; // only a half-written line so far
          continue;
        }
        // Transcripts only grow; if what we synced is still the beginning of
        // the file, uploading is safe. Otherwise fall through to a full compare.
        if (content.length > S.size && sha256(content.subarray(0, S.size)) === S.sha) {
          await upload(sid, content);
          result.pushed.push(sid);
          continue;
        }
      }

      if (state === 'remote-ahead') {
        if (!canPull) continue;
        const [incoming, mine] = [await fetchRemote(sid), await readLocal(sid)];
        if (!isPrefix(mine, incoming)) await backup(sid, mine);
        await install(sid, incoming, R.etag);
        result.pulled.push(sid);
        continue;
      }

      // No saved state, or both sides moved: look at the actual content.
      const [incoming, mine] = [await fetchRemote(sid), await readLocal(sid)];
      if (mine.equals(incoming)) {
        touched[sid] = { size: mine.length, sha: sha256(mine), etag: R.etag, at: new Date(now).toISOString() };
        result.unchanged++;
      } else if (isPrefix(mine, incoming)) {
        if (!canPull) continue;
        await install(sid, incoming, R.etag);
        result.pulled.push(sid);
      } else if (isPrefix(incoming, mine)) {
        if (!canPush) continue;
        await upload(sid, mine);
        result.pushed.push(sid);
      } else {
        // Real divergence: the session was continued on two machines. Keep
        // this machine's version under the original id, and keep the other
        // one as a separate session so nothing is lost.
        if (S?.forkedEtag !== R.etag) {
          const forkId = randomUUID();
          const title = JSON.stringify({
            type: 'custom-title',
            customTitle: `[diverged copy of ${sid.slice(0, 8)}, from another machine]`,
            sessionId: forkId,
          });
          const forked = Buffer.from(incoming.toString('utf8').split(sid).join(forkId) + title + '\n', 'utf8');
          await install(forkId, forked, undefined);
          await upload(forkId, forked);
          result.forked.push({ session: sid, fork: forkId });
          touched[sid] = { ...(S || {}), forkedEtag: R.etag };
          await saveState(key, touched);
        }
        if (canPush) {
          await upload(sid, mine);
          result.pushed.push(sid);
        }
      }
    } catch (e) {
      result.errors.push({ session: sid, message: e.message });
    }
  }

  await saveState(key, touched);
  return result;
}

// ---------- "this conversation moved" note for resumed sessions ----------

// Last working directory recorded in a transcript (read from its tail).
export async function lastCwd(transcriptPath) {
  let handle;
  try {
    handle = await fs.open(transcriptPath, 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"cwd"')) continue;
      try {
        const cwd = JSON.parse(lines[i]).cwd;
        if (typeof cwd === 'string') return cwd;
      } catch {}
    }
  } catch {
  } finally {
    await handle?.close();
  }
  return null;
}

export { samePath };
