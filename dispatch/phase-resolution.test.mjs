import assert from 'node:assert/strict';
import test from 'node:test';
import { repo } from './fixture.mjs';
import { endPhase, startPhase, syncPhase } from './isolated.mjs';
import { work } from './worker.mjs';

const file = 'Source/A.cpp', other = 'Source/B.cpp', map = 'Content/L.umap';
function setup(t, paths) {
  const q = repo(t);
  const version = { cwd: q.cwd, space: '851b53bb43c015ae', job: 1, files: [] };
  const job = { cwd: q.cwd, ticket: 1, title: '同步', dynamic: true, isolated: true,
    phase: 1, paths, standards: [], ue: paths.includes(map) };
  const { task, git } = startPhase({ job, version });
  version.task = task;
  return { ...q, job, version, task, gitStart: git,
    finish: () => endPhase({ job, version, last: git }).git };
}

test('only the recorded text conflict can be loaded, resumed and resolved before delivery', async t => {
  const q = setup(t, [file, other]);
  const { task, version } = q;
  q.write(file, 'local text\n', task.path);
  q.write(other, 'earlier work\n', task.path);
  const last = q.finish();
  q.write(file, 'main text\n');
  q.write(map, 'new map');
  q.git('commit', '-qam', 'main');
  const head = q.git('rev-parse', 'HEAD');
  const grant = { ...q.job, phase: 2, paths: [map], ue: true };
  await assert.rejects(work('syncPhase', { job: grant, version, last }), error => {
    assert.match(error.message, /文本冲突/);
    assert.deepEqual(error.verifiedClean, [map]);
    assert.deepEqual(error.syncConflict, { head, paths: [file] });
    assert.equal(q.read('files/' + file, error.backup), 'local text\n');
    last.syncConflict = error.syncConflict;
    return true;
  });
  assert.equal(q.git('-C', task.path, 'rev-parse', 'HEAD'), task.head);
  assert.equal(q.read(file, task.path), 'local text\n');
  const job = { ...grant, paths: [file], ue: false };
  const args = { job, version, last, force: true, resolve: true };
  await assert.rejects(syncPhase({ ...args, job: grant }), /授权/);
  await assert.rejects(syncPhase({ ...args, job: { ...job, paths: [other] } }), /授权/);
  await assert.rejects(syncPhase({ ...args, last: { ...last, syncConflict: { head: task.head, paths: [file] } } }), /主线版本/);
  const opened = await work('syncPhase', args);
  assert.equal(opened.task.head, head);
  assert.equal(q.read('files/' + file, opened.backup), 'local text\n');
  assert.match(q.read(file, task.path), /^<<<<<<< [^\n]*\nlocal text\n=======\nmain text\n>>>>>>> /);
  assert.equal(q.read(other, task.path), 'earlier work\n');
  assert.equal(q.read(map, task.path), 'new map');
  assert.deepEqual(opened.git.resolving, [file]);
  assert.equal(opened.git.syncConflict, undefined);
  version.task = opened.task;
  const current = { job, version, last: opened.git };
  assert.deepEqual(startPhase(current).git.resolving, [file]);
  await assert.rejects(syncPhase({ ...current, force: true }), /先解决/);
  const result = { files: [file, other] };
  assert.throws(() => endPhase(current), /冲突标记/);
  assert.throws(() => endPhase({ ...current, result }), /冲突标记/);
  q.write(file, 'local\n=======\nmain\n', task.path);
  assert.throws(() => endPhase(current), /冲突标记/);
  q.write(file, Buffer.from([0, 1]), task.path);
  assert.throws(() => endPhase(current), /二进制/);
  q.write(file, 'local and main\n', task.path);
  assert.equal(endPhase(current).git.resolving, undefined);
  const delivery = endPhase({ ...current, result });
  assert.equal(q.git('show', delivery.tip + ':' + file), 'local and main');
  assert.equal(q.git('show', delivery.tip + ':' + other), 'earlier work');
  assert.equal(q.git('rev-parse', 'HEAD'), head);
  assert.equal(q.read(file), 'main text\n');
});

test('a changed binary never offers or accepts text coordination', async t => {
  const q = setup(t, [map]);
  q.write(map, 'private binary', q.task.path);
  const last = q.finish();
  q.write(map, 'main binary');
  q.git('commit', '-qam', 'main');
  const job = { ...q.job, phase: 2, ue: false };
  await assert.rejects(syncPhase({ job, version: q.version, last }), error => {
    assert.equal(error.syncConflict, undefined);
    assert.match(error.message, /资产/);
    return true;
  });
  last.syncConflict = { head: q.git('rev-parse', 'HEAD'), paths: [map] };
  await assert.rejects(syncPhase({ job, version: q.version, last, force: true, resolve: true }), /资产/);
  assert.equal(q.read(map, q.task.path), 'private binary');
  assert.equal(q.git('-C', q.task.path, 'rev-parse', 'HEAD'), q.task.head);
});

test('pre-launch cleanup accepts current-phase proof and rejects stale or changed work', async t => {
  const { job, task, gitStart: last, write } = setup(t, [map]);
  const check = state => work('cleanReservations', { job, task, last: state });
  assert.deepEqual(await check(last), [map]);
  assert.deepEqual(await check({ ...last, phase: 8 }), []);
  write(map, 'editor change', task.path);
  await assert.rejects(check(last), /上阶段记录/);
});

test('a rewritten target cannot bypass the ancestry check through an unrelated grant', async t => {
  const q = setup(t, [file]);
  const unrelated = q.git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated root');
  q.git('branch', '-m', 'previous-main');
  q.git('switch', '-qc', 'main', unrelated);
  await assert.rejects(syncPhase({ job: { ...q.job, phase: 2 }, version: q.version, last: q.gitStart }), /历史已改写/);
});
