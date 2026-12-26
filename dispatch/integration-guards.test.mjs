import assert from 'node:assert/strict';
import test from 'node:test';
import { repo } from './fixture.mjs';
import { commitGit } from './git.mjs';
import { LocalChanges } from './monitor.mjs';
import { openTask, plan, publish } from './worktrees.mjs';

const file = 'Source/A.cpp';
const map = 'Content/L.umap';

function fixture(t) {
  const r = repo(t);
  const params = { cwd: r.cwd, space: '0123456789abcdef', standards: [] };
  const open = (job, repair, previous) => openTask({ ...params, job, repair, previous });
  const freeze = (task, files, repair) => {
    const tip = commitGit(task.path, { branch: task.name, head: task.head, dirty: [] },
      files, 'task', { origin: r.cwd });
    return { ...params, task, tip, files, repair, id: 1, ticket: 1 };
  };
  return { ...r, open, freeze };
}

test('a forced refresh during a scan sees external staging and coalesces waiting readers', async t => {
  const { cwd, git, write } = fixture(t);
  const scans = new LocalChanges();
  t.after(() => scans.close());
  write(file, 'external');
  const old = await scans.scan(cwd);
  assert.equal(old.changes[0].staged, false);
  const entry = scans.entries.get(cwd);
  // Simulate a scan that read the index before git add but has not replied yet.
  const reply = Promise.withResolvers();
  entry.pending = reply.promise.finally(() => { entry.pending = null; });
  git('add', '--', file);
  const requests = [scans.scan(cwd, true), scans.scan(cwd, true)];
  reply.resolve(old);
  const [first, second] = await Promise.all(requests);
  assert.equal(first.changes[0].staged, true);
  assert.equal(first, second);
});

test('a recreated main cannot revive removed changes before the initial combination or on a return', t => {
  const { git, write, open, freeze } = fixture(t);
  const initial = git('rev-parse', 'HEAD');
  write('notes.md', 'withdrawn change');
  git('commit', '-qam', 'intermediate');
  const task = open(1);
  write(file, 'own change', task.path);
  const delivery = freeze(task, [file]);
  git('branch', '-m', 'intermediate');
  git('switch', '-qc', 'main', initial);
  assert.throws(() => plan(delivery), /历史已改写/);
  assert.throws(() => open(2, undefined, { ...task, head: delivery.tip }), /历史已改写/);
  assert.equal(git('rev-parse', 'HEAD'), initial);
});

test('repair binds the parent branch and includes its frozen asset and the child resolution', t => {
  const { git, write, read, open, freeze } = fixture(t);
  const parent = open(1);
  write(file, 'parent edit\n', parent.path);
  write(map, 'new map', parent.path);
  const delivery = freeze(parent, [map, file]);
  write(file, 'main edit\n');
  git('commit', '-qam', 'main');
  const combined = plan(delivery);
  const repair = { job: 1, targetBranch: parent.targetBranch, target: combined.target, base: combined.base,
    conflicts: combined.conflicts, seed: combined.candidate, files: delivery.files };
  assert.deepEqual(combined.conflicts, [file]);
  git('switch', '-qc', 'other');
  assert.throws(() => open(2, repair), /切换分支/);
  git('switch', '-q', 'main');
  const child = open(2, repair);
  write(file, 'combined\n', child.path);
  const fixed = freeze(child, [file], repair);
  fixed.plan = plan(fixed);
  fixed.evidence = fixed.plan;
  assert.deepEqual(new Set(fixed.plan.delta), new Set([file, map]));
  assert.throws(() => publish({ ...fixed, repair: { ...repair, targetBranch: 'other' } }), /切换分支/);
  assert.throws(() => publish({ ...fixed, repair: { ...repair, files: [file] } }), /超出.*范围/);
  write(map, 'unrelated map');
  git('commit', '-qam', 'asset on main');
  assert.throws(() => plan(fixed), /二进制资产/);
  assert.equal(read(map), 'unrelated map');
});

test('a mainline rename cannot redirect an edit into an unregistered path', t => {
  const { git, open, freeze, write, read } = fixture(t);
  const task = open(1);
  const next = 'Source/Renamed.cpp';
  write(file, read(file).replace('one', 'new line'), task.path);
  const delivery = freeze(task, [file]);
  git('mv', file, next);
  git('commit', '-qm', 'rename');
  const candidate = plan(delivery);
  assert.deepEqual(candidate.conflicts, [file]);
  assert(!candidate.delta.includes(next));
  assert.match(read(next), /^one/);
});

test('a union attribute cannot silently combine conflicting text in an ordinary delivery', t => {
  const { git, write, open, freeze } = fixture(t);
  write('.gitattributes', '*.cpp merge=union\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'union');
  const task = open(1);
  write(file, 'agent\n', task.path);
  const delivery = freeze(task, [file]);
  write(file, 'producer\n');
  git('commit', '-qam', 'producer');
  assert.throws(() => plan(delivery), /union/);
  git('rm', '-q', '.gitattributes');
  git('commit', '-qm', 'remove attribute');
  git('config', 'merge.default', 'union');
  assert.throws(() => plan(delivery), /union/);
  git('config', 'merge.default', 'text');
  assert.deepEqual(plan(delivery).conflicts, [file]);
});

test('a clean candidate must stay in scope and add no markers, allowing existing lines and headings', t => {
  const { git, open, freeze, write } = fixture(t);
  write(file, '<<<<<<< existing example\none\n');
  git('commit', '-qam', 'pre-existing marker');
  const task = open(1);
  write(file, '<<<<<<< existing example\nHeading\n=======\n', task.path);
  const update = freeze(task, [file]);
  assert.throws(() => plan({ ...update, files: ['other.cpp'] }), /超出.*范围/);
  assert.deepEqual(plan(update).conflicts, []);
  const bad = open(2);
  write(file, '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> incoming\n', bad.path);
  const conflict = freeze(bad, [file]);
  assert.throws(() => plan(conflict), /冲突标记/);
  const old = { target: bad.head, candidate: conflict.tip, tip: conflict.tip, conflicts: [] };
  assert.throws(() => publish({ ...conflict, plan: old, evidence: old }), /冲突标记/);
  assert.equal(git('rev-parse', 'HEAD'), bad.head);
});
