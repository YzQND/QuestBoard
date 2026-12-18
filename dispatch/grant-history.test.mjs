import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { finishGit, gitGrant, prepareGit } from './delivery.mjs';

const script = 'tools/build.py', source = 'Source/Actor.cpp', other = 'Source/Other.cpp';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'qb-grant-history-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (path, text) => writeFileSync(join(cwd, path), text);
  const read = path => readFileSync(join(cwd, path), 'utf8');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'QuestBoard Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'core.autocrlf', 'false');
  for (const dir of ['tools', 'Source']) mkdirSync(join(cwd, dir));
  for (const path of [script, source, other, 'manual']) write(path, 'base ' + path);
  git('add', '.');
  git('commit', '-qm', 'base');

  // Round-trip the grant state as JSON just like the queue does on resume.
  const rows = new Map();
  const queue = {
    gitState: id => rows.has(id) ? JSON.parse(rows.get(id)) : undefined,
    saveGit: (id, state) => rows.set(id, JSON.stringify(state)),
  };
  const store = { control: run => run(queue) };
  function grant(phase, paths) {
    const job = { cwd, id: 1, ticket: 22, title: 'Water', phase, paths, dynamic: true, exclusive: false };
    const state = prepareGit(store, job, true);
    return {
      info: gitGrant(job, state),
      release: () => finishGit(queue, job, state, null),
      submit: (...files) => finishGit(queue, job, state, { files }),
    };
  }
  return { git, write, read, grant, queue };
}

test('a later file grant accepts earlier commits while preserving pending, staged and unrelated work', t => {
  const { git, write, read, grant } = fixture(t);
  const first = grant(1, ['tools']);
  write(script, 'new tool');
  write(source, 'GM change');
  first.release();
  git('commit', '-qm', 'GM', '--only', '--', source);
  const gm = git('rev-parse', 'HEAD');
  write(other, 'unfinished by another job');
  write('manual', 'user staged');
  git('add', 'manual');
  write('manual', 'user unstaged');
  const next = grant(2, ['tools', 'Source']);
  assert.deepEqual(next.info.pending, [script]);
  assert.deepEqual(next.info.protected, [other]);
  write(source, read(source) + ' + water');
  const id = next.submit(script, source);
  assert.equal(git('rev-parse', id + '^'), gm);
  assert.equal(git('show', 'HEAD:' + source), 'GM change + water');
  assert.equal(git('show', 'HEAD:' + script), 'new tool');
  assert.equal(git('show', 'HEAD:' + other), 'base ' + other);
  assert.equal(read(other), 'unfinished by another job');
  assert.equal(git('show', ':manual'), 'user staged');
  assert.equal(read('manual'), 'user unstaged');
});

test('a pending file retains its original conflict check across phase boundaries', t => {
  const { git, write, read, grant } = fixture(t);
  const first = grant(1, ['tools']);
  write(script, 'pending work');
  first.release();
  // Move HEAD without touching the pending file's bytes or timestamps.
  const different = git('rev-parse', 'HEAD:' + other);
  git('update-index', '--cacheinfo', '100644,' + different + ',' + script);
  git('commit', '-qm', 'another commit to the pending path');
  const head = git('rev-parse', 'HEAD');
  assert.throws(() => grant(2, [script, source]).submit(script), /同一文件|冲突/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(read(script), 'pending work');
});

test('a same-phase resume never absorbs a conflicting commit after the new file was granted', t => {
  const { git, write, read, grant } = fixture(t);
  grant(1, ['tools']).release();
  grant(2, [source]);
  write(source, 'concurrent change');
  git('commit', '-qm', 'other', '--only', '--', source);
  const head = git('rev-parse', 'HEAD');
  write(source, 'local work');
  assert.throws(() => grant(2, [source]).submit(source), /同一文件|冲突/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('show', 'HEAD:' + source), 'concurrent change');
  assert.equal(read(source), 'local work');
});

test('previously granted directories stay protected even after narrowing and a revert', t => {
  const { git, write, grant } = fixture(t);
  grant(1, ['Source']).release();
  write(source, 'changed by someone else');
  git('commit', '-qm', 'external', '--only', '--', source);
  write(source, 'base ' + source);
  git('commit', '-qm', 'restore', '--only', '--', source);
  const next = grant(2, [source]);
  write(source, 'new edit');
  assert.throws(() => next.submit(source), /同一文件.*Actor.cpp/);
});

test('legacy queued grants without scope history fail closed when the original scope is unknown', t => {
  const { git, write, grant, queue } = fixture(t);
  grant(1, ['tools']).release();
  const legacy = queue.gitState(1);
  delete legacy.base.grants;
  queue.saveGit(1, legacy);
  write(source, 'external change');
  git('commit', '-qm', 'external', '--only', '--', source);
  const next = grant(2, [source]);
  write(source, 'new edit');
  assert.throws(() => next.submit(source), /同一文件/);
});
