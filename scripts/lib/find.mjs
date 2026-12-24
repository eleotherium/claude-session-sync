// Search every conversation, here and in the remote, by title and text.

import { promises as fs } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { claudeDir, fetchSession, homeDir, listLocal, writeAtomic } from './core.mjs';
import { foldersByKey, listEverything } from './projects.mjs';

const DAY = 86400000;

// Accents and case do not matter: "promocoes" finds "Promoções".
export const fold = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n') : '';

// What is worth searching: the title and what each side said. Tool calls and
// their output are left out, they are most of the bytes and match everything.
export function digest(buf) {
  const out = { title: '', first: null, last: null, texts: [] };
  let aiTitle = '';
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.type === 'custom-title') out.title = d.customTitle || out.title;
    else if (d.type === 'ai-title') aiTitle = d.aiTitle || aiTitle;
    if (d.type !== 'user' && d.type !== 'assistant') continue;
    if (d.timestamp) {
      out.first ??= d.timestamp;
      out.last = d.timestamp;
    }
    if (d.isMeta) continue;
    const text = textOf(d.message?.content ?? d.message).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    if (text) out.texts.push([d.type === 'user' ? 'u' : 'a', text]);
  }
  out.title ||= aiTitle || out.texts.find(([who, t]) => who === 'u' && !t.startsWith('<'))?.[1].replace(/\s+/g, ' ').slice(0, 80) || '';
  return out;
}

// Reading everything again on each search would take minutes, so digests are
// kept in <home>/index and rebuilt only when the session changed.
async function cachedDigest(sid, tag, read) {
  const file = join(homeDir(), 'index', `${sid}.json.gz`);
  try {
    const saved = JSON.parse(gunzipSync(await fs.readFile(file)).toString('utf8'));
    if (saved.tag === tag) return saved.digest;
  } catch {}
  const fresh = digest(await read());
  await writeAtomic(file, gzipSync(JSON.stringify({ tag, digest: fresh })));
  return fresh;
}

// Every word must appear somewhere. The title weighs most, then what the
// person wrote, then what Claude wrote.
export function match(d, words) {
  const title = fold(d.title);
  const counts = words.map((w) => (title.includes(w) ? 100 : 0));
  let best = null;
  for (const [who, text] of d.texts) {
    const folded = fold(text);
    let hits = 0;
    words.forEach((w, i) => {
      if (!folded.includes(w)) return;
      hits++;
      counts[i] += who === 'u' ? 10 : 1;
    });
    const value = hits * 2 + (who === 'u' ? 1 : 0);
    if (hits && value > (best?.value ?? 0)) best = { value, who, text };
  }
  if (counts.some((c) => !c)) return null;
  // The rarest word decides, so one very common word cannot carry a result.
  return { score: Math.min(...counts), snippet: best ? snippet(best.text, words) : '' };
}

function snippet(text, words) {
  const flat = text.replace(/\s+/g, ' ');
  const at = Math.max(0, Math.min(...words.map((w) => fold(flat).indexOf(w)).filter((i) => i >= 0)));
  const start = Math.max(0, at - 60);
  return `${start ? '...' : ''}${flat.slice(start, start + 180)}${start + 180 < flat.length ? '...' : ''}`;
}

export async function find({ backend, config, words, all = false, now = Date.now() }) {
  const wanted = words.map(fold).filter(Boolean);
  const sessions = new Map();
  const root = join(claudeDir(), 'projects');
  const folders = await foldersByKey(config);
  const byDir = new Map();
  for (const [key, list] of folders) for (const f of list) byDir.set(f.projectDir.toLowerCase(), { key, cwd: f.cwd });

  for (const entry of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    for (const [sid, st] of await listLocal(dir)) {
      if (sessions.get(sid)?.size >= st.size) continue;
      const { key = null, cwd = null } = byDir.get(dir.toLowerCase()) || {};
      const file = join(dir, `${sid}.jsonl`);
      sessions.set(sid, { sid, size: st.size, key, cwd, dir, here: true, tag: `local-${st.size}`, read: () => fs.readFile(file) });
    }
  }

  const result = { matches: [], searched: 0, skippedOld: 0, errors: [], remoteError: null };
  try {
    for (const [key, remote] of await listEverything(backend, config)) {
      for (const [sid, obj] of remote) {
        if (sessions.has(sid)) {
          sessions.get(sid).key ??= key;
          continue;
        }
        if (!all && config.maxAgeDays && now - obj.lastModified.getTime() > config.maxAgeDays * DAY) {
          result.skippedOld++;
          continue;
        }
        sessions.set(sid, { sid, key, cwd: folders.get(key)?.[0].cwd || null, here: false, tag: `remote-${obj.etag}`, read: () => fetchSession(backend, config, key, sid) });
      }
    }
  } catch (e) {
    result.remoteError = e.message; // still useful offline
  }

  const queue = [...sessions.values()];
  const worker = async () => {
    for (let s; (s = queue.pop()); ) {
      try {
        const d = await cachedDigest(s.sid, s.tag, s.read);
        result.searched++;
        const m = match(d, wanted);
        if (m) result.matches.push({ session: s.sid, title: d.title, first: d.first, last: d.last, key: s.key, folder: s.cwd, here: s.here, ...m });
      } catch (e) {
        result.errors.push({ session: s.sid, message: e.message });
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  result.matches.sort((a, b) => b.score - a.score || ((a.last || '') < (b.last || '') ? 1 : -1));
  return result;
}
