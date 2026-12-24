#!/usr/bin/env node
// session-sync: carry Claude Code conversations between machines.
// Usage: node session-sync.mjs <command> [options]   (see `help`)

import { promises as fs, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  classify,
  configPath,
  homeDir,
  isExcluded,
  lastCwd,
  listRemote,
  loadConfig,
  loadState,
  log,
  machineName,
  makeBackend,
  projectDirFor,
  repoKey,
  samePath,
  saveState,
  SESSION_FILE,
  syncProject,
  withLock,
} from './lib/core.mjs';
import { find } from './lib/find.mjs';
import { planEverywhere, pullEverywhere } from './lib/projects.mjs';

const SELF = fileURLToPath(import.meta.url);

const HELP = `session-sync - carry Claude Code conversations between machines

Commands (run inside the project folder):
  init      Write the config. S3-compatible storage:
              init --endpoint <url> --bucket <name> --access-key-id <id>
                   --secret-access-key <secret> [--region auto] [--prefix sessions]
            or a plain folder (already synced by something else):
              init --dir <path>
            Add --max-age-days <n> to change the 30-day window (0 = no limit).
  doctor    Check the config by writing, reading and deleting a test object.
  status    Show this project's key and the state of each session.
  pull      Bring sessions that are newer or missing here.
  push      Send sessions that are newer or missing there.
  sync      Both.
  find      Search the title and text of every conversation, on this machine and
            in the remote: find <words> [--limit 10]
  hook      Entry point for Claude Code hooks (reads the hook JSON on stdin).

Options:
  --cwd <path>         Act on another project folder instead of the current one.
  --session <id>       Only this session.
  --all                Ignore the max-age window.
  --everywhere         With pull or status: every project in the remote, each into
                       its own folder on this machine.
  --everything         Same as --everywhere --all.
  --key <key>          Use this key instead of the one derived from the git remote.
  --json               Machine-readable output.

Config: ${configPath()}
Every setting can also come from SESSION_SYNC_* environment variables.`;

// Options without a value, so they never swallow the word that follows.
const FLAGS = new Set(['all', 'everywhere', 'everything', 'help', 'json']);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      args._.push(a);
      continue;
    }
    const [name, inline] = a.slice(2).split(/=(.*)/s);
    const camel = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (inline !== undefined) args[camel] = inline;
    else if (!FLAGS.has(camel) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) args[camel] = argv[++i];
    else args[camel] = true;
  }
  if (args.everything) args.everywhere = args.all = true;
  return args;
}

const short = (sid) => sid.slice(0, 8);

function requireConfig() {
  const config = loadConfig();
  if (!config) {
    throw new Error(`session-sync is not configured yet. Run "init" first (see "help"). Config file: ${configPath()}`);
  }
  return config;
}

function target(args, config) {
  const cwd = resolve(args.cwd || process.cwd());
  return {
    cwd,
    projectDir: args.projectDir ? resolve(args.projectDir) : projectDirFor(cwd),
    key: args.key || repoKey(cwd, config),
  };
}

const shortList = (sids) => sids.slice(0, 5).map(short).join(', ') + (sids.length > 5 ? ', ...' : '');

function summarize(result) {
  const parts = [];
  if (result.pulled.length) parts.push(`pulled ${result.pulled.length} (${shortList(result.pulled)})`);
  if (result.pushed.length) parts.push(`pushed ${result.pushed.length} (${shortList(result.pushed)})`);
  const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  if (result.bytesUp) parts.push(`${kb(result.bytesUp)} sent`);
  if (result.bytesDown) parts.push(`${kb(result.bytesDown)} received`);
  if (result.forked.length) {
    parts.push(`${result.forked.length} diverged, other copy kept as ${result.forked.map((f) => short(f.fork)).join(', ')}`);
  }
  if (result.skippedOld) parts.push(`${result.skippedOld} older than the max-age window skipped`);
  if (result.deferred) parts.push(`${result.deferred} left for later`);
  if (result.lowDisk) parts.push('stopped: the disk is almost full');
  if (result.errors.length) parts.push(`${result.errors.length} failed (${result.errors.map((e) => `${short(e.session)}: ${e.message}`).join('; ')})`);
  if (!parts.length) parts.push('nothing to do');
  return parts.join('; ');
}

async function runSync(mode, args) {
  const config = requireConfig();
  const { cwd, projectDir, key } = target(args, config);
  if (isExcluded(key, config.exclude)) {
    return { key, excluded: true, pulled: [], pushed: [], forked: [], errors: [], skippedOld: 0, deferred: 0, unchanged: 0, bytesUp: 0, bytesDown: 0 };
  }
  const backend = makeBackend(config);
  // The lock may run this more than once (another hook asked for one more
  // round while we were busy): report everything that happened, not the last round.
  let total;
  const run = async () => {
    const r = await syncProject({ backend, config, projectDir, key, mode, only: args.session, all: Boolean(args.all), deadline: args.deadline });
    if (total) {
      for (const k of ['pulled', 'pushed', 'forked', 'errors']) r[k] = [...total[k], ...r[k]];
      for (const k of ['bytesUp', 'bytesDown']) r[k] += total[k];
      r.skippedOld = Math.max(r.skippedOld, total.skippedOld);
    }
    return (total = r);
  };
  const result = mode === 'pull' ? await run() : await withLock(args.session || `project-${Buffer.from(key).toString('hex').slice(0, 40)}`, run);
  if (result.busy) return { key, busy: true, pulled: [], pushed: [], forked: [], errors: [], skippedOld: 0, deferred: 0, unchanged: 0, bytesUp: 0, bytesDown: 0 };
  await log(`${mode} ${key} [${machineName(config)}] ${cwd}: ${summarize(result)}`);
  return result;
}

// Every project in the remote, not just the one in `cwd`.
async function runEverywhere(args) {
  const config = requireConfig();
  const backend = makeBackend(config);
  const run = () => pullEverywhere({ backend, config, all: Boolean(args.all), skipKey: args.skipKey, deadline: args.deadline });
  const result = await withLock('everywhere', run);
  if (!result.busy) await log(`pull everywhere [${machineName(config)}]: ${summarize(result)}`);
  return result;
}

// ---------- commands ----------

async function cmdEverywhere(args) {
  const result = await runEverywhere(args);
  if (args.json) return console.log(JSON.stringify(result, null, 2));
  if (result.busy) return console.log('Another pull of every project is already running.');
  console.log(`All projects: ${summarize(result)}`);
  for (const h of result.homeless) console.log(`  no folder on this machine: ${h.key} (${h.sessions})`);
  if (result.errors.length) process.exitCode = 1;
}

async function cmdStatusEverywhere(args) {
  const config = requireConfig();
  const plan = await planEverywhere({ backend: makeBackend(config), config, all: Boolean(args.all) });
  const rows = plan.map((p) => ({ key: p.key, folder: p.folder?.cwd || null, sessions: p.sessions.size, upToDate: p.upToDate, toPull: p.toPull, old: p.old }));
  if (args.json) return console.log(JSON.stringify(rows, null, 2));
  for (const r of rows) {
    console.log(`${r.key}\n  ${r.folder || '(no folder on this machine)'}`);
    console.log(`  ${r.sessions} in the remote: ${r.upToDate} up to date, ${r.toPull} to pull, ${r.old} older than the window`);
  }
}

async function cmdFind(args) {
  const words = args._.slice(1).join(' ').split(/\s+/).filter(Boolean);
  if (!words.length) throw new Error('say what to look for: find <words>');
  const config = requireConfig();
  const result = await find({ backend: makeBackend(config), config, words, all: Boolean(args.all) });
  if (args.json) return console.log(JSON.stringify(result, null, 2));
  const limit = Number(args.limit) || 10;
  for (const m of result.matches.slice(0, limit)) {
    const day = (t) => (t || '').slice(0, 10);
    console.log(`${m.title || '(no title)'}`);
    console.log(`  ${day(m.first)}${day(m.last) !== day(m.first) ? ` to ${day(m.last)}` : ''}  ${m.key || 'not synced'}${m.here ? '' : '  (only in the remote)'}`);
    if (m.snippet) console.log(`  "${m.snippet}"`);
    if (!m.folder) {
      console.log(`  No folder for it on this machine${m.here ? '' : ': clone the repository and open claude there'}. Session ${m.session}`);
    } else {
      if (!m.here) console.log(`  node "${SELF}" pull --cwd "${m.folder}" --session ${m.session}`);
      console.log(`  cd "${m.folder}"\n  claude --resume ${m.session}`);
    }
    console.log('');
  }
  const notes = [`${result.matches.length} found in ${result.searched} conversations`];
  if (result.matches.length > limit) notes.push(`showing ${limit}, use --limit for more`);
  if (result.skippedOld) notes.push(`${result.skippedOld} older ones only in the remote not searched, use --all`);
  if (result.errors.length) notes.push(`${result.errors.length} could not be read`);
  if (result.remoteError) notes.push(`remote not searched: ${result.remoteError}`);
  console.log(notes.join('; '));
}

async function cmdSync(mode, args) {
  if (args.everywhere) {
    if (mode !== 'pull') throw new Error('--everywhere works with pull and status only');
    return cmdEverywhere(args);
  }
  const result = await runSync(mode, args);
  if (args.json) return console.log(JSON.stringify(result, null, 2));
  if (result.excluded) return console.log(`${result.key}: excluded by config`);
  if (result.busy) return console.log(`${result.key}: another sync is running, it will pick this up`);
  console.log(`${result.key}: ${summarize(result)}`);
  if (result.errors.length) process.exitCode = 1;
}

async function cmdInit(args) {
  const file = configPath();
  let config = {};
  try {
    config = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {}
  if (args.dir) {
    config.backend = 'dir';
    config.dir = { path: resolve(String(args.dir)) };
  } else {
    const s3 = { ...(config.s3 || {}) };
    if (args.endpoint) s3.endpoint = String(args.endpoint).replace(/\/+$/, '');
    if (args.bucket) s3.bucket = String(args.bucket);
    if (args.region) s3.region = String(args.region);
    if (args.accessKeyId) s3.accessKeyId = String(args.accessKeyId);
    if (args.secretAccessKey) s3.secretAccessKey = String(args.secretAccessKey);
    s3.region ||= 'auto';
    const missing = ['endpoint', 'bucket', 'accessKeyId', 'secretAccessKey'].filter((k) => !s3[k]);
    if (missing.length) throw new Error(`missing: ${missing.map((k) => '--' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())).join(', ')}`);
    config.backend = 's3';
    config.s3 = s3;
  }
  if (args.prefix) config.prefix = String(args.prefix);
  if (args.maxAgeDays !== undefined) config.maxAgeDays = Number(args.maxAgeDays);
  if (args.machine) config.machine = String(args.machine);
  await fs.mkdir(homeDir(), { recursive: true });
  await fs.writeFile(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  try {
    await fs.chmod(file, 0o600);
  } catch {}
  console.log(`Config written to ${file}`);
  console.log('Run "doctor" to check it. Keep this file out of git: it holds your storage credentials.');
}

async function cmdDoctor() {
  const config = requireConfig();
  const backend = makeBackend(config);
  const key = `${config.prefix}/_doctor/${randomBytes(6).toString('hex')}.txt`;
  const body = Buffer.from(`session-sync doctor ${new Date().toISOString()}`);
  console.log(`Backend: ${backend.describe()}, prefix "${config.prefix}"`);
  await backend.put(key, body, 'text/plain');
  console.log('  write  ok');
  const listed = await backend.list(`${config.prefix}/_doctor/`);
  if (!listed.some((o) => o.key === key)) throw new Error('wrote an object but it does not show up in the listing');
  console.log('  list   ok');
  const back = await backend.get(key);
  if (!back || !back.equals(body)) throw new Error('read back something different from what was written');
  console.log('  read   ok');
  await backend.del(key);
  console.log('  delete ok');
  console.log('All good.');
}

async function cmdStatus(args) {
  if (args.everywhere) return cmdStatusEverywhere(args);
  const config = loadConfig();
  const cwd = resolve(args.cwd || process.cwd());
  if (!config) {
    console.log(`Not configured. Run "init" (config file: ${configPath()}).`);
    console.log(`This folder's key would be: ${args.key || repoKey(cwd, {})}`);
    return;
  }
  const { projectDir, key } = target(args, config);
  const backend = makeBackend(config);
  const [remote, saved] = await Promise.all([listRemote(backend, config, key), loadState(key)]);
  const local = new Map();
  if (existsSync(projectDir)) {
    for (const name of await fs.readdir(projectDir)) {
      if (!SESSION_FILE.test(name)) continue;
      const st = await fs.stat(`${projectDir}/${name}`);
      local.set(name.slice(0, -6), { size: st.size, mtime: st.mtime });
    }
  }
  const rows = [...new Set([...local.keys(), ...remote.keys()])].map((sid) => {
    const [L, R] = [local.get(sid), remote.get(sid)];
    return { session: sid, state: classify(L, R, saved[sid]), localBytes: L?.size ?? null, changed: (L?.mtime || R?.lastModified).toISOString() };
  });
  rows.sort((a, b) => (a.changed < b.changed ? 1 : -1));
  if (args.json) return console.log(JSON.stringify({ key, projectDir, backend: backend.describe(), sessions: rows }, null, 2));
  console.log(`Machine:  ${machineName(config)}`);
  console.log(`Backend:  ${backend.describe()}, prefix "${config.prefix}"`);
  console.log(`Key:      ${key}${isExcluded(key, config.exclude) ? '  (excluded by config)' : ''}`);
  console.log(`Sessions: ${projectDir}`);
  const counts = {};
  for (const r of rows) counts[r.state] = (counts[r.state] || 0) + 1;
  console.log(`          ${rows.length} total: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`);
  for (const r of rows.filter((r) => r.state !== 'in-sync').slice(0, 30)) {
    console.log(`  ${r.session}  ${r.state.padEnd(12)}  ${r.changed.slice(0, 16).replace('T', ' ')}`);
  }
}

// ---------- hooks ----------

async function readStdin() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

// Uploads run in a separate process so the hook returns at once and the
// upload survives Claude Code exiting.
function detach(args) {
  const child = spawn(process.execPath, [SELF, ...args], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

// The other projects, in the background and at most once every few minutes, so
// their conversations are already here when they are opened.
const EVERYWHERE_EVERY = 5 * 60000;
async function detachEverywhere(config, skipKey) {
  if (!config.hooks.pullOnStart || !config.hooks.pullEverywhere) return;
  const mark = join(homeDir(), 'locks', 'everywhere.last');
  try {
    if (Date.now() - (await fs.stat(mark)).mtimeMs < EVERYWHERE_EVERY) return;
  } catch {}
  await fs.mkdir(dirname(mark), { recursive: true });
  await fs.writeFile(mark, '');
  detach(['hook-everywhere', '--skip-key', skipKey]);
}

async function cmdHook(args) {
  const input = await readStdin();
  const event = args._[1] || input.hook_event_name;
  const config = loadConfig();
  if (!config || !input.cwd) return; // not set up: stay silent
  // `input.cwd` follows every `cd` Claude runs, so it cannot identify the
  // project. CLAUDE_PROJECT_DIR is where the session was started.
  const cwd = process.env.CLAUDE_PROJECT_DIR && existsSync(process.env.CLAUDE_PROJECT_DIR) ? resolve(process.env.CLAUDE_PROJECT_DIR) : input.cwd;
  const projectDir = input.transcript_path ? dirname(input.transcript_path) : projectDirFor(cwd);
  const key = repoKey(cwd, config);
  if (isExcluded(key, config.exclude)) return;

  if (event === 'SessionStart') {
    if (input.source !== 'compact') await detachEverywhere(config, key);
    if (input.source === 'resume' || input.source === 'fork') {
      // Only for a session that was downloaded and not resumed here yet. The
      // working directory recorded in a transcript also changes with every
      // `cd`, so comparing directories alone would give false alarms.
      const sid = String(input.session_id || '').toLowerCase();
      const entry = (await loadState(key))[sid];
      if (!entry?.arrived) return;
      await saveState(key, { [sid]: { ...entry, arrived: false } });
      const before = input.transcript_path ? await lastCwd(input.transcript_path) : null;
      if (before && !samePath(before, cwd)) {
        console.log(
          `[session-sync] This conversation was last active in a different working directory: ${before}\n` +
            `The working directory is now: ${cwd}\n` +
            'It was most likely continued from another machine. Absolute paths, background processes, temporary files and ' +
            'uncommitted changes mentioned earlier in this conversation may not exist here: check before relying on them.'
        );
      }
      return;
    }
    if (input.source === 'compact') return;
    if (!config.hooks.pullOnStart) return;
    const result = await runSync('pull', { cwd, projectDir, key, deadline: Date.now() + 40000 });
    detach(['push', '--cwd', cwd, '--project-dir', projectDir, '--key', key]); // backlog, in the background
    if (result.pulled.length || result.forked.length || result.errors.length || result.deferred) {
      console.log(`[session-sync] ${key}: ${summarize(result)}. Sessions from other machines are available in /resume.`);
    }
    return;
  }

  // While a long turn is running, push what is already written, at most once
  // every `midTurnSeconds`, so shutting the machine down loses little.
  if (event === 'PostToolUse' || event === 'UserPromptSubmit') {
    const every = Number(config.hooks.midTurnSeconds);
    if (!config.hooks.pushOnStop || !input.session_id || !(every > 0)) return;
    const mark = join(homeDir(), 'locks', `${input.session_id}.last`);
    try {
      if (Date.now() - (await fs.stat(mark)).mtimeMs < every * 1000) return;
    } catch {}
    await fs.mkdir(dirname(mark), { recursive: true });
    await fs.writeFile(mark, '');
    detach(['push', '--cwd', cwd, '--project-dir', projectDir, '--key', key, '--session', input.session_id]);
    return;
  }

  if (event === 'Stop' || event === 'SessionEnd') {
    if (!config.hooks.pushOnStop || !input.session_id) return;
    detach(['push', '--cwd', cwd, '--project-dir', projectDir, '--key', key, '--session', input.session_id]);
  }
}

// ---------- main ----------

const args = parseArgs(process.argv.slice(2));
const command = args._[0] || 'help';
try {
  if (command === 'help' || args.help) console.log(HELP);
  else if (command === 'init') await cmdInit(args);
  else if (command === 'doctor') await cmdDoctor();
  else if (command === 'status') await cmdStatus(args);
  else if (['pull', 'push', 'sync'].includes(command)) await cmdSync(command, args);
  else if (command === 'find') await cmdFind(args);
  else if (command === 'hook') await cmdHook(args);
  // Under the lock's 10-minute limit; what is left goes in the next run.
  else if (command === 'hook-everywhere') await runEverywhere({ skipKey: args.skipKey, deadline: Date.now() + 8 * 60000 });
  else {
    console.error(`Unknown command "${command}".\n\n${HELP}`);
    process.exitCode = 2;
  }
} catch (e) {
  if (command.startsWith('hook')) {
    await log(`hook error: ${e.message}`); // a hook must never break the session
  } else {
    console.error(`session-sync: ${e.message}`);
    process.exitCode = 1;
  }
}
