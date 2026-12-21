// Run with: node --test
// Two "machines" are simulated in one process: each has its own projects
// folder and its own session-sync state, and they share a "dir" remote.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, readdirSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { classify, encodeCwd, isExcluded, normalizeRemote, syncProject } from '../scripts/lib/core.mjs';
import { DirBackend } from '../scripts/lib/dir.mjs';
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
