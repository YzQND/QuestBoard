import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { beginGit, commitGit, gitFailure } from './git.mjs';

test('Git diagnostics distinguish transient failures and keep private stderr out of the board', () => {
  const failure = (code, stderr = '') => gitFailure('status', { error: { code }, status: 128, stderr }, 60000);
  assert.match(failure('ETIMEDOUT').message, /status.*ETIMEDOUT.*60/);
  assert.equal(failure('ETIMEDOUT').recovery, 'retry');
  const locked = failure(null, "fatal: Unable to create 'private/index.lock': File exists.");
  assert.equal(locked.recovery, 'retry');
  assert.doesNotMatch(locked.message, /private/);
  for (const e of [failure('ENOBUFS'), failure(null, 'fatal: index file corrupt'),
    failure('EACCES'), failure(null, 'fatal: private data')]) {
    assert.equal(e.recovery, undefined);
    assert.doesNotMatch(e.message, /private/);
  }
});

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'qb-commit-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (name, text) => writeFileSync(join(cwd, name), text);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  assert.equal(beginGit(cwd), null);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'QuestBoard Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'core.quotepath', 'false');
  git('config', 'core.autocrlf', 'false');
  for (const file of ['a', 'b', 'manual', 'old']) write(file, 'base');
  write('.gitignore', 'ignored\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return { cwd, git, write };
}

test('independent grants commit only listed files, preserving staged and unstaged work', t => {
  const { cwd, git, write } = fixture(t);
  write('manual', 'staged');
  git('add', 'manual');
  write('manual', 'in progress');
  const a = JSON.parse(JSON.stringify(beginGit(cwd)));
  assert.equal(a.branch, 'main');
  assert.deepEqual(a.dirty, ['manual']);
  write('a', 'first');
  const b = beginGit(cwd);
  write('b', 'second');
  write('新 文件', 'new');
  rmSync(join(cwd, 'old'));
  const first = commitGit(cwd, a, ['a'], '第一项');
  assert.equal(git('show', '--name-only', '--format=', first), 'a');
  assert.equal(git('show', '--format=%s', '--no-patch', first), '第一项');
  const second = commitGit(cwd, b, ['b', '新 文件', 'old'], 'second');
  assert.equal(git('rev-parse', second + '^'), first);
  assert.deepEqual(git('show', '--name-only', '--format=', second).split('\n').sort(), ['b', 'old', '新 文件'].sort());
  assert.equal(git('show', ':manual'), 'staged');
  assert.equal(git('show', 'HEAD:manual'), 'base');
  assert.equal(git('status', '--short'), 'MM manual');
  assert.equal(readFileSync(join(cwd, 'manual'), 'utf8'), 'in progress');
});

test('old changes, new staging, conflicting commits and branch switches hold delivery', t => {
  const { cwd, git, write } = fixture(t);
  write('old', 'someone else');
  write('untracked', 'someone else');
  const b = beginGit(cwd);
  write('a', 'work');
  for (const file of ['untracked', 'old']) {
    assert.throws(() => commitGit(cwd, b, ['a', file], 'bad'), /授权前/);
  }
  write('b', 'staged after grant');
  git('add', 'b');
  assert.throws(() => commitGit(cwd, b, ['b'], 'bad'), /暂存/);
  write('intent', 'reserved after grant');
  git('add', '-N', 'intent');
  assert.throws(() => commitGit(cwd, b, ['intent'], 'bad'), /暂存/);
  git('commit', '-qm', 'someone else');
  write('b', 'changed again');
  assert.throws(() => commitGit(cwd, b, ['b'], 'bad'), /同一文件/);
  git('switch', '-qc', 'other');
  assert.throws(() => commitGit(cwd, b, ['a'], 'bad'), /分支/);
  git('switch', '--detach', '-q');
  assert.throws(() => beginGit(cwd), /分支/);
});

test('unsafe paths, no-op files and locked or merging repositories remain untouched', t => {
  const { cwd, git, write } = fixture(t);
  const b = beginGit(cwd);
  write('ignored', 'secret');
  write('a', 'changed');
  mkdirSync(join(cwd, 'nested'));
  write('nested/file', 'changed');
  symlinkSync(join(cwd, 'nested'), join(cwd, 'linked'), 'junction');
  for (const file of ['../outside', '.git/HEAD', '.gitmodules', '.gitattributes', ':(glob)*', 'ignored',
    'nested', 'linked/file', 'b', 'a', 'nested/../a', 'missing']) {
    assert.throws(() => commitGit(cwd, b, ['a', file], 'bad'), e => e.safe && e.status === 409);
  }
  write('.git/index.lock', 'owned elsewhere');
  assert.throws(() => commitGit(cwd, b, ['a'], 'bad'), /繁忙/);
  assert.equal(readFileSync(join(cwd, '.git/index.lock'), 'utf8'), 'owned elsewhere');
  rmSync(join(cwd, '.git/index.lock'));
  write('.git/MERGE_HEAD', b.head);
  assert.throws(() => commitGit(cwd, b, ['a'], 'bad'), /尚未结束/);
  assert.equal(git('rev-parse', 'HEAD'), b.head);
  assert.equal(git('diff', '--cached', '--name-only'), '');
});

test('a repository cannot launch hooks or external filters through the broker', t => {
  const { cwd, git, write } = fixture(t);
  git('config', 'core.hooksPath', 'hooks');
  mkdirSync(join(cwd, 'hooks'));
  writeFileSync(join(cwd, 'hooks/reference-transaction'), '#!/bin/sh\necho bad > hook-ran\n', { mode: 0o755 });
  git('config', 'filter.external.clean', 'echo bad > filter-ran; cat');
  write('.gitattributes', 'b filter=external\n');
  const b = beginGit(cwd);
  write('b', 'filtered');
  assert.throws(() => commitGit(cwd, b, ['b'], 'bad'), /过滤器/);
  write('a', 'normal');
  assert.match(commitGit(cwd, b, ['a'], 'normal'), /^[a-f0-9]{40,64}$/);
  assert.equal(existsSync(join(cwd, 'hook-ran')), false);
  assert.equal(existsSync(join(cwd, 'filter-ran')), false);
});

test('changed ignore rules and Git index flags cannot reveal previously hidden edits', t => {
  const { cwd, git, write } = fixture(t);
  mkdirSync(join(cwd, 'ignored'));
  write('ignored/user', 'private');
  git('update-index', '--assume-unchanged', 'a');
  write('a', 'hidden');
  const b = beginGit(cwd);
  git('update-index', '--no-assume-unchanged', 'a');
  write('.gitignore', '');
  for (const file of ['ignored/user', 'a']) {
    assert.throws(() => commitGit(cwd, b, [file], 'bad'), /忽略/);
  }
  mkdirSync(join(cwd, 'stage'));
  write('stage/x', 'other work');
  git('add', 'stage/x');
  rmSync(join(cwd, 'stage'), { recursive: true });
  write('stage', 'replacement');
  assert.throws(() => commitGit(cwd, b, ['stage'], 'bad'), /暂存/);
  assert.equal(git('show', ':stage/x'), 'other work');
  mkdirSync(join(cwd, 'redirected'));
  git('config', 'core.worktree', join(cwd, 'redirected'));
  assert.throws(() => beginGit(cwd), /工作区/);
});
