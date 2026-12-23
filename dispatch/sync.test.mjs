import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { repo } from './fixture.mjs';
import { syncTask } from './sync.mjs';
import { openTask } from './worktrees.mjs';

const file = 'Source/A.cpp', other = 'Source/B.cpp', map = 'Content/L.umap';
const space = 'fa71bce143da0000';
function setup(t) {
  const q = repo(t);
  const { cwd, write, git, read } = q;
  const task = openTask({ cwd, space, job: 1, standards: [] });
  const put = (path, data) => write(path, data, task.path);
  const get = path => read(path, task.path);
  const local = (...args) => git('-C', task.path, ...args);
  const stamp = name => {
    const stat = lstatSync(join(task.path, name), { bigint: true, throwIfNoEntry: false });
    return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : 'deleted';
  };
  const grant = (...paths) => {
    const pending = paths.map(p => [p, stamp(p)]);
    return dirty => {
      if (dirty.length !== pending.length || pending.some(([p, before]) => !dirty.includes(p) || before !== stamp(p)))
        throw Object.assign(new Error('未获授权的改动'), { safe: true });
    };
  };
  const sync = (options = {}) => syncTask({ cwd, task, verifyPending: grant(), ...options });
  const update = () => {
    git('add', '-A');
    git('commit', '-qm', 'other delivery');
    return git('rev-parse', 'HEAD');
  };
  return { ...q, task, sync, update, get, put, local, grant, stamp };
}

test('sync combines independent text hunks, preserves pending additions and deletions, and advances only the linked checkout', t => {
  const { task, read, write, git, sync, update, get, put, local, grant } = setup(t);
  const extra = 'Tools/新增.py';
  const original = read(file);
  const mine = original.replace('one', 'agent');
  put(file, mine);
  put(extra, 'tool');
  unlinkSync(join(task.path, other));
  write(file, original.replace('five', 'main'));
  write(map, 'main map');
  write('New/folder/intro.txt', 'new');
  const head = update();
  const expected = mine.replace('five', 'main');
  const verifyPending = grant(file, extra, other);
  let checked;
  const result = sync({ paths: [map], verifyPending, expectedHead: head, afterSync(value) {
    assert.equal(get(file), expected);
    assert.equal(local('rev-parse', 'HEAD'), head);
    checked = value;
  } });
  assert.equal(checked, result);
  assert.equal(result.task.path, task.path);
  assert.equal(result.task.refreshedFrom, task.head);
  assert.equal(result.task.base, head);
  assert.equal(result.task.head, head);
  assert.deepEqual(result.merged, [file]);
  assert.deepEqual(new Set(result.dirty), new Set([file, other, extra]));
  assert.equal(get(map), 'main map');
  assert.equal(get('New/folder/intro.txt'), 'new');
  assert.equal(get(file), expected);
  assert.equal(get(extra), 'tool');
  assert(!existsSync(join(task.path, other)));
  assert.equal(local('diff', '--cached', '--name-only'), '');
  assert.equal(local('branch', '--show-current'), task.name);
  assert.equal(read('files/' + file, result.backup), mine);
  assert.equal(read('files/' + extra, result.backup), 'tool');
  assert.equal(JSON.parse(read('manifest.json', result.backup)).to, head);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(read(file), original.replace('five', 'main'));
});

test('auto sync skips unrelated updates, manual sync applies them and checks the requested target', t => {
  const { task, sync, write, get, put, update, grant, local } = setup(t);
  put(other, 'local');
  write(map, 'new map');
  const head = update();
  const options = { paths: [other], verifyPending: grant(other) };
  const cached = local('ls-files', '--debug', '--', file);
  assert.match(cached, /mtime: [1-9]/);
  assert.equal(sync(options).task, task);
  assert.equal(get(map), 'map');
  assert.throws(() => sync({ ...options, force: true, expectedHead: task.head }), /主线版本/);
  const result = sync({ ...options, force: true, expectedHead: head });
  assert.deepEqual(result.dirty, [other]);
  assert.deepEqual(result.merged, []);
  assert.equal(get(map), 'new map');
  assert.equal(get(other), 'local');
  assert.equal(local('ls-files', '--debug', '--', file), cached);
  assert.equal(local('rev-parse', 'HEAD'), head);
});

test('failed final permission audit restores the exact edits, task branch, index and usable replacement stamps', t => {
  const { task, sync, put, get, read, write, update, grant, local, stamp, cwd, git } = setup(t);
  const mine = read(file).replace('one', 'local');
  put(file, mine);
  write(file, read(file).replace('five', 'main'));
  unlinkSync(join(cwd, other));
  write('Added/Nested/Example.txt', 'newly tracked');
  const head = update();
  const index = join(cwd, '.git', 'worktrees', 'job-1', 'index');
  const before = readFileSync(index);
  assert.throws(() => sync({ verifyPending: grant(file), afterSync() {
    assert.equal(get(file), mine.replace('five', 'main'));
    assert.equal(local('rev-parse', 'HEAD'), head);
    throw Object.assign(new Error('权限已变化'), { safe: true });
  } }), error => {
    assert.match(error.message, /权限已变化/);
    assert.equal(error.restored.head, task.head);
    assert.deepEqual(error.restored.pending, [[file, stamp(file)]]);
    assert.equal(read('files/' + file, error.backup), mine);
    return true;
  });
  assert.deepEqual(readFileSync(index), before);
  assert(!existsSync(index + '.lock'));
  assert.equal(local('rev-parse', 'HEAD'), task.head);
  assert.equal(get(file), mine);
  assert.equal(get(other), 'base\n');
  assert(!existsSync(join(task.path, 'Added')));
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
});

test('text conflicts, changed assets, binaries and unauthorized or staged edits never advance the task', t => {
  const { task, put, get, read, write, update, sync, grant, local } = setup(t);
  write(file, 'main version\n');
  write(map, 'main map');
  write(other, 'binary\0main');
  update();
  put(file, 'private version\n');
  assert.throws(() => sync({ verifyPending: grant(file) }), error => {
    assert.match(error.message, /文本冲突/);
    assert.equal(read('files/' + file, error.backup), 'private version\n');
    return true;
  });
  assert.equal(get(file), 'private version\n');
  put(file, 'one\ntwo\nthree\nfour\nfive\n');
  put(map, 'local map');
  assert.throws(() => sync({ verifyPending: grant(map) }), /资产/);
  assert.equal(get(map), 'local map');
  put(map, 'map');
  put(other, 'local\0binary');
  assert.throws(() => sync({ verifyPending: grant(other) }), /二进制/);
  const before = grant(other);
  put(other, 'external edit');
  assert.throws(() => sync({ verifyPending: before }), /未获授权/);
  local('add', other);
  assert.throws(() => sync({ verifyPending: grant(other) }), /暂存/);
  assert.equal(get(other), 'external edit');
  assert.equal(local('rev-parse', 'HEAD'), task.head);
  assert.equal(read(other), 'binary\0main');
});

test('manual sync of an up-to-date branch backs up recorded edits and never legitimizes a new edit', t => {
  const { task, sync, read, put, grant } = setup(t);
  put(file, 'authorized work');
  const verifyPending = grant(file);
  const result = sync({ verifyPending, force: true });
  assert.equal(result.task.head, task.head);
  assert.equal(read('files/' + file, result.backup), 'authorized work');
  put(file, 'not my edit');
  assert.throws(() => sync({ force: true, verifyPending }), /未获授权/);
  assert.equal(read('files/' + file, result.backup), 'authorized work');
});

test('dirty or rewritten main and changed Git ignore or attribute rules stop sync without touching the task', t => {
  const { task, sync, put, get, write, update, grant, git, local } = setup(t);
  const extra = 'Tools/Generated.py';
  put(extra, 'pending');
  const force = () => sync({ force: true, verifyPending: grant(extra) });
  write(file, 'uncommitted');
  assert.throws(force, /本地改动/);
  write('.gitignore', 'Saved/\nTools/\n');
  update();
  assert.throws(force, /忽略规则.*Generated\.py/);
  write('.gitignore', 'Saved/\n');
  write('.gitattributes', '*.cpp merge=union\n');
  update();
  assert.throws(force, /元数据/);
  const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated root');
  git('branch', '-m', 'previous-main');
  git('switch', '-qc', 'main', unrelated);
  assert.throws(force, /历史已改写/);
  assert.equal(get(extra), 'pending');
  assert.equal(local('rev-parse', 'HEAD'), task.head);
});

test('a concurrent edit during final audit is kept, with an external backup and no renewed grant', t => {
  const { put, get, read, write, update, sync, grant } = setup(t);
  const mine = read(file).replace('one', 'mine');
  put(file, mine);
  write(file, read(file).replace('five', 'new main'));
  update();
  assert.throws(() => sync({ verifyPending: grant(file), afterSync() { put(file, 'human edit'); } }), error => {
    assert.match(error.message, /人工核对/);
    assert.equal(error.restored, undefined);
    assert.equal(read('files/' + file, error.backup), mine);
    return true;
  });
  assert.equal(get(file), 'human edit');
});

test('requesting a changed directory updates the entire snapshot and clears an identical pending edit', t => {
  const { sync, update, get, write, grant, put } = setup(t);
  write(map, 'new map');
  const head = update();
  const fresh = sync({ paths: ['Content'] });
  assert.equal(fresh.task.head, head);
  assert.equal(get(map), 'new map');
  put(file, 'same change');
  write(file, 'same change');
  const next = update();
  const result = sync({ task: fresh.task, verifyPending: grant(file) });
  assert.equal(result.task.head, next);
  assert.deepEqual(result.dirty, []);
  assert.equal(get(file), 'same change');
});
