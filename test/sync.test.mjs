// Run with: node --test
// Two "machines" are simulated in one process: each has its own projects
// folder and its own session-sync state, and they share a "dir" remote.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, readdirSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { classify, encodeCwd, isExcluded, normalizeRemote, syncProject } from '../scripts/lib/core.mjs';
import { DirBackend } from '../scripts/lib/dir.mjs';
import { digest, find, match } from '../scripts/lib/find.mjs';
import { planEverywhere, pullEverywhere } from '../scripts/lib/projects.mjs';
import { canonicalQuery, signRequest } from '../scripts/lib/s3.mjs';

const KEY = 'github.com/someone/project';

function world() {
  const root = mkdtempSync(join(os.tmpdir(), 'session-sync-test-'));
  const remote = join(root, 'remote');
  let puts = 0;
  const machine = (name) => {
    const projectDir = join(root, name, 'projects', 'whatever-path');
    const home = join(root, name, 'session-sync');
    mkdirSync(projectDir, { recursive: true });
    return {
      projectDir,
      file: (sid) => join(projectDir, `${sid}.jsonl`),
      sessions: () => readdirSync(projectDir).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)),
      run: async (mode, extra = {}) => {
        process.env.SESSION_SYNC_HOME = home;
        const backend = new DirBackend({ path: remote });
        const put = backend.put.bind(backend);
        const { beforeManifestWrite, ...rest } = extra;
        backend.put = async (...a) => {
          puts++;
          if (beforeManifestWrite && a[0].endsWith('.json')) await beforeManifestWrite();
          return put(...a);
        };
        return syncProject({ backend, config: { prefix: 'sessions', maxAgeDays: 30, machine: name }, projectDir, key: KEY, mode, ...rest });
      },
    };
  };
  return { A: machine('desktop'), B: machine('laptop'), puts: () => puts };
}

const line = (sid, text) => JSON.stringify({ type: 'user', sessionId: sid, message: text }) + '\n';

test('git remotes in every shape map to the same key', () => {
  const expected = 'github.com/owner/repo';
  for (const url of [
    'https://github.com/Owner/Repo.git',
    'https://github.com/Owner/Repo',
    'https://user:secret-token@github.com/Owner/Repo.git',
    'git@github.com:Owner/Repo.git',
    'ssh://git@github.com:22/Owner/Repo.git',
    'git://github.com/Owner/Repo/',
  ]) {
    assert.equal(normalizeRemote(url), expected, url);
  }
  assert.equal(normalizeRemote('git@gitlab.com:group/sub/repo.git'), 'gitlab.com/group/sub/repo');
  assert.equal(normalizeRemote('C:\\repos\\thing'), null);
  assert.equal(normalizeRemote('/srv/git/thing.git'), null);
  assert.equal(normalizeRemote('file:///srv/git/thing.git'), null);
  assert.equal(normalizeRemote(''), null);
});

test('project folder name and exclude patterns', () => {
  assert.equal(encodeCwd('C:\\Users\\me\\My Repo - copy'), 'C--Users-me-My-Repo---copy');
  assert.equal(encodeCwd('/home/me/repo.js'), '-home-me-repo-js');
  assert.ok(isExcluded('_local/scratch', ['_local/*']));
  assert.ok(!isExcluded('github.com/a/b', ['_local/*', '_home']));
});

test('SigV4 matches the AWS reference vector (get-vanilla)', () => {
  const headers = signRequest({
    method: 'GET',
    host: 'example.amazonaws.com',
    path: '/',
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 'service',
    now: new Date('2015-08-30T12:36:00Z'),
  });
  assert.match(headers.authorization, /Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31$/);
  assert.equal(canonicalQuery({ prefix: 'a b/c', 'list-type': '2', skip: undefined }), 'list-type=2&prefix=a%20b%2Fc');
});

test('a session started on one machine shows up on the other, and comes back longer', async () => {
  const { A, B, puts } = world();
  const sid = randomUUID();
  writeFileSync(A.file(sid), line(sid, 'hello from the desktop'));

  let r = await A.run('push');
  assert.deepEqual(r.pushed, [sid]);
  r = await B.run('pull');
  assert.deepEqual(r.pulled, [sid]);
  assert.equal(readFileSync(B.file(sid), 'utf8'), readFileSync(A.file(sid), 'utf8'));

  appendFileSync(B.file(sid), line(sid, 'continued on the laptop'));
  r = await B.run('push', { only: sid });
  assert.deepEqual(r.pushed, [sid]);

  r = await A.run('sync');
  assert.deepEqual(r.pulled, [sid]);
  assert.match(readFileSync(A.file(sid), 'utf8'), /continued on the laptop/);

  const before = puts();
  r = await A.run('sync');
  await B.run('sync');
  assert.equal(r.unchanged, 1);
  assert.equal(puts(), before, 'nothing is uploaded when both sides already match');
});

test('pull never uploads and push never overwrites local files', async () => {
  const { A, B } = world();
  const [one, two] = [randomUUID(), randomUUID()];
  writeFileSync(A.file(one), line(one, 'only on A'));
  writeFileSync(B.file(two), line(two, 'only on B'));
  await A.run('push');
  const r = await B.run('pull');
  assert.deepEqual(r.pulled, [one]);
  assert.deepEqual(r.pushed, []);
  const back = await A.run('push');
  assert.deepEqual(back.pulled, []);
  assert.deepEqual(A.sessions(), [one]);
});

test('a half-written last line is not shipped', async () => {
  const { A, B } = world();
  const sid = randomUUID();
  writeFileSync(A.file(sid), line(sid, 'complete') + '{"type":"user","mess');
  await A.run('push');
  await B.run('pull');
  assert.equal(readFileSync(B.file(sid), 'utf8'), line(sid, 'complete'));
  const again = await A.run('push');
  assert.deepEqual(again.pushed, [], 'still only the half line: nothing new to send');
});

test('sessions older than the window are left alone unless asked for', async () => {
  const { A } = world();
  const [fresh, old] = [randomUUID(), randomUUID()];
  writeFileSync(A.file(fresh), line(fresh, 'new'));
  writeFileSync(A.file(old), line(old, 'old'));
  const longAgo = new Date(Date.now() - 90 * 86400000);
  utimesSync(A.file(old), longAgo, longAgo);
  let r = await A.run('push');
  assert.deepEqual(r.pushed, [fresh]);
  assert.equal(r.skippedOld, 1);
  r = await A.run('push', { all: true });
  assert.deepEqual(r.pushed, [old]);
});

test('a session continued on both machines keeps both versions', async () => {
  const { A, B } = world();
  const sid = randomUUID();
  writeFileSync(A.file(sid), line(sid, 'shared start'));
  await A.run('push');
  await B.run('pull');

  appendFileSync(A.file(sid), line(sid, 'desktop went this way'));
  appendFileSync(B.file(sid), line(sid, 'laptop went that way'));
  await B.run('push');

  const r = await A.run('sync');
  assert.equal(r.forked.length, 1);
  const fork = r.forked[0].fork;
  assert.match(readFileSync(A.file(sid), 'utf8'), /desktop went this way/);
  const forked = readFileSync(A.file(fork), 'utf8');
  assert.match(forked, /laptop went that way/);
  assert.ok(!forked.includes(sid), 'the copy is rewritten to its own session id');
  for (const l of forked.trim().split('\n')) assert.equal(JSON.parse(l).sessionId, fork);

  // The laptop converges: it gets the desktop's version and the copy of its own.
  const rb = await B.run('sync');
  assert.equal(rb.forked.length, 0);
  assert.match(readFileSync(B.file(sid), 'utf8'), /desktop went this way/);
  assert.match(readFileSync(B.file(fork), 'utf8'), /laptop went that way/);

  // And then everything is quiet.
  const [qa, qb] = [await A.run('sync'), await B.run('sync')];
  for (const q of [qa, qb]) assert.deepEqual([q.pulled, q.pushed, q.forked, q.errors], [[], [], [], []]);
});

test('first contact without saved state: identical, longer and shorter copies', async () => {
  const { A, B } = world();
  const sid = randomUUID();
  writeFileSync(A.file(sid), line(sid, 'one'));
  await A.run('push');
  // B got the same file some other way (copied by hand), then it grew there.
  writeFileSync(B.file(sid), line(sid, 'one'));
  let r = await B.run('sync');
  assert.equal(r.unchanged, 1);
  appendFileSync(B.file(sid), line(sid, 'two'));
  r = await B.run('sync');
  assert.deepEqual(r.pushed, [sid]);
  assert.equal(classify({ size: 5 }, { etag: 'x' }, { size: 5, etag: 'x' }), 'in-sync');
  assert.equal(classify({ size: 9 }, { etag: 'x' }, { size: 5, etag: 'x' }), 'local-ahead');
  assert.equal(classify({ size: 5 }, { etag: 'y' }, { size: 5, etag: 'x' }), 'remote-ahead');
  assert.equal(classify({ size: 9 }, { etag: 'y' }, { size: 5, etag: 'x' }), 'both-changed');
  assert.ok(existsSync(A.file(sid)));
});

test('an upload sends only what was added, and a download fetches only what is missing', async () => {
  const { A, B } = world();
  const sid = randomUUID();
  const big = Array.from({ length: 400 }, (_, i) => line(sid, `turn ${i} ${randomUUID()}${randomUUID()}`)).join('');
  writeFileSync(A.file(sid), big);
  const first = await A.run('push');
  await B.run('pull');

  appendFileSync(A.file(sid), line(sid, 'one more turn'));
  const second = await A.run('push', { only: sid });
  assert.deepEqual(second.pushed, [sid]);
  assert.ok(second.bytesUp * 20 < first.bytesUp, `second upload (${second.bytesUp} B) should be a sliver of the first (${first.bytesUp} B)`);

  const pulled = await B.run('pull');
  assert.deepEqual(pulled.pulled, [sid]);
  assert.ok(pulled.bytesDown * 20 < first.bytesUp, 'only the new segment is downloaded');
  assert.equal(readFileSync(B.file(sid), 'utf8'), readFileSync(A.file(sid), 'utf8'));
});

test('segments are merged into one after many uploads, and late readers still catch up', async () => {
  const { A, B } = world();
  const sid = randomUUID();
  writeFileSync(A.file(sid), line(sid, 'start'));
  await A.run('push');
  await B.run('pull'); // B stops here, 40 uploads behind
  for (let i = 0; i < 40; i++) {
    appendFileSync(A.file(sid), line(sid, `turn ${i}`));
    const r = await A.run('push', { only: sid });
    assert.deepEqual(r.pushed, [sid]);
  }
  const segDir = join(A.projectDir, '..', '..', '..', 'remote', 'sessions', ...KEY.split('/'), '.seg', sid);
  assert.ok(readdirSync(segDir).length <= 33, `segments on the remote: ${readdirSync(segDir).length}`);
  const r = await B.run('sync');
  assert.deepEqual([r.pulled, r.errors], [[sid], []]);
  assert.equal(readFileSync(B.file(sid), 'utf8'), readFileSync(A.file(sid), 'utf8'));
});

test('two machines writing the same session at the same instant never overwrite each other', async () => {
  const { A, B } = world();
  const sid = randomUUID();
  writeFileSync(A.file(sid), line(sid, 'shared start'));
  await A.run('push');
  await B.run('pull');
  appendFileSync(A.file(sid), line(sid, 'desktop'));
  appendFileSync(B.file(sid), line(sid, 'laptop'));

  // B reads the remote state, then A's upload lands before B writes.
  let raced = false;
  const r = await B.run('push', {
    only: sid,
    beforeManifestWrite: async () => {
      if (raced) return;
      raced = true;
      await A.run('push', { only: sid });
    },
  });
  assert.equal(r.deferred, 1);
  assert.deepEqual(r.pushed, []);

  // Next run: B sees A's version, keeps both.
  const again = await B.run('sync');
  assert.equal(again.forked.length, 1);
  assert.match(readFileSync(B.file(again.forked[0].fork), 'utf8'), /desktop/);
  assert.match(readFileSync(B.file(sid), 'utf8'), /laptop/);
});

// ---------- every project at once ----------

// A machine with real folders and git remotes, sharing A's remote.
function computer(remoteDir) {
  const root = mkdtempSync(join(os.tmpdir(), 'session-sync-pc-'));
  const claude = join(root, '.claude');
  const config = { prefix: 'sessions', maxAgeDays: 30, machine: 'pc', keys: {}, exclude: [] };
  const backend = new DirBackend({ path: remoteDir });
  const folders = [];
  const enter = () => {
    process.env.CLAUDE_CONFIG_DIR = claude;
    process.env.SESSION_SYNC_HOME = join(claude, 'session-sync');
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(claude, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(folders.map((f) => [f, {}])) }));
  };
  return {
    config,
    folder(name, key) {
      const cwd = join(root, name);
      mkdirSync(cwd, { recursive: true });
      if (key) {
        execFileSync('git', ['init', '-q', cwd]);
        execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', `https://${key}.git`]);
      }
      folders.push(cwd);
      const projectDir = join(claude, 'projects', encodeCwd(cwd));
      return { cwd, projectDir, file: (sid) => join(projectDir, `${sid}.jsonl`) };
    },
    pull: (extra = {}) => (enter(), pullEverywhere({ backend, config, minFree: 0, ...extra })),
    plan: () => (enter(), planEverywhere({ backend, config })),
    push: (projectDir, key) => (enter(), syncProject({ backend, config, projectDir, key, mode: 'push' })),
    find: (words, extra = {}) => (enter(), find({ backend, config, words, ...extra })),
  };
}

const say = (sid, text, type = 'user') => JSON.stringify({ type, sessionId: sid, timestamp: '2026-01-02T03:04:05Z', message: { content: text } }) + '\n';

async function laptopWith(sessions) {
  const remote = mkdtempSync(join(os.tmpdir(), 'session-sync-remote-'));
  const laptop = computer(remote);
  const cloned = {};
  for (const [key, sid, content] of sessions) {
    const f = (cloned[key] ??= laptop.folder(key.replaceAll('/', '_'), key));
    mkdirSync(f.projectDir, { recursive: true });
    writeFileSync(f.file(sid), content);
    await laptop.push(f.projectDir, key);
  }
  return remote;
}

test('pull everywhere puts each conversation in the folder of its repository', async () => {
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  const remote = await laptopWith([['github.com/me/one', a, say(a, 'one')], ['github.com/me/two', b, say(b, 'two')], ['github.com/me/not-cloned', c, say(c, 'three')]]);
  const pc = computer(remote);
  const one = pc.folder('work/uno', 'github.com/me/one');
  const two = pc.folder('dos', 'github.com/me/two');
  const r = await pc.pull();
  assert.deepEqual(r.pulled.sort(), [a, b].sort());
  assert.ok(existsSync(one.file(a)) && existsSync(two.file(b)));
  assert.deepEqual(r.homeless, [{ key: 'github.com/me/not-cloned', sessions: 1 }]);
  assert.deepEqual((await pc.pull()).pulled, []);
});

test('pull everywhere uses the repository root, and leaves a session where it already is', async () => {
  const [a, b] = [randomUUID(), randomUUID()];
  const key = 'github.com/me/repo';
  const remote = await laptopWith([[key, a, say(a, 'x') + say(a, 'y')], [key, b, say(b, 'z')]]);
  const pc = computer(remote);
  const sub = pc.folder('repo/packages/api');
  const root = pc.folder('repo', key);
  mkdirSync(sub.projectDir, { recursive: true });
  writeFileSync(sub.file(a), say(a, 'x'));
  await pc.pull();
  assert.equal(readFileSync(sub.file(a), 'utf8'), say(a, 'x') + say(a, 'y'));
  assert.ok(!existsSync(root.file(a)), 'no second copy');
  assert.ok(existsSync(root.file(b)));
});

test('pull everywhere skips the current project, old sessions, divergence and a full disk', async () => {
  const sid = randomUUID();
  const key = 'github.com/me/repo';
  const remote = await laptopWith([[key, sid, say(sid, 'theirs')]]);
  const pc = computer(remote);
  const f = pc.folder('repo', key);
  assert.deepEqual((await pc.pull({ skipKey: key })).pulled, []);
  const full = await pc.pull({ minFree: Infinity });
  assert.ok(full.lowDisk && full.deferred === 1 && !existsSync(f.file(sid)));

  mkdirSync(f.projectDir, { recursive: true });
  writeFileSync(f.file(sid), say(sid, 'mine'));
  const r = await pc.pull();
  assert.deepEqual([r.pulled, r.forked, r.deferred], [[], [], 1]);
  assert.equal(readFileSync(f.file(sid), 'utf8'), say(sid, 'mine'));

  const old = new Date(Date.now() - 60 * 86400000);
  utimesSync(join(remote, 'sessions', ...key.split('/'), `${sid}.json`), old, old);
  const other = computer(remote);
  const g = other.folder('repo', key);
  assert.equal((await other.pull()).skippedOld, 1);
  assert.equal((await other.plan())[0].old, 1);
  await other.pull({ all: true });
  assert.ok(existsSync(g.file(sid)));
});

test('a line written while a newer copy is being downloaded is not lost', async () => {
  const { A, B } = world();
  const sid = randomUUID();
  writeFileSync(A.file(sid), line(sid, '1'));
  await A.run('push');
  await B.run('pull');
  appendFileSync(A.file(sid), line(sid, '2'));
  await A.run('push');
  const get = DirBackend.prototype.get;
  DirBackend.prototype.get = async function (key) {
    if (key.endsWith('.gz')) appendFileSync(B.file(sid), line(sid, 'typed meanwhile'));
    return get.call(this, key);
  };
  try {
    const r = await B.run('pull');
    assert.deepEqual([r.pulled, r.deferred], [[], 1]);
  } finally {
    DirBackend.prototype.get = get;
  }
  assert.match(readFileSync(B.file(sid), 'utf8'), /typed meanwhile/);
});

test('find looks here and in the remote, ignoring accents and tool output', async () => {
  const [a, b] = [randomUUID(), randomUUID()];
  const remote = await laptopWith([
    ['github.com/me/cloud-only', a, say(a, 'monitora o grupo de Promoções') + JSON.stringify({ type: 'ai-title', aiTitle: 'Relay' }) + '\n'],
    ['github.com/me/repo', b, say(b, [{ type: 'tool_result', content: 'grupo promoções' }]) + say(b, 'grupo', 'assistant')],
  ]);
  const pc = computer(remote);
  pc.folder('repo', 'github.com/me/repo');
  await pc.pull();
  const r = await pc.find(['PROMOCOES', 'grupo']);
  assert.deepEqual(r.matches.map((m) => [m.session, m.title, m.here, m.folder]), [[a, 'Relay', false, null]]);
  assert.equal(r.searched, 2);
  assert.deepEqual((await pc.find(['promocoes'])).matches.map((m) => m.session), [a]); // from the index
  assert.equal(match(digest(Buffer.from(say(b, 'only one'))), ['one', 'missing']), null);
});
