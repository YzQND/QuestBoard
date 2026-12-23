import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { repo } from './fixture.mjs';
import { prepareReverse, previewReverse } from './reverse.mjs';
import { area, confirmVerification, loadVerification, plan, publish, retireTask } from './worktrees.mjs';

const space = '00ab00cd00ef0123', source = 'Source/A.cpp', map = 'Content/L.umap';

function history(t) {
  const fixture = repo(t);
  const { cwd, git } = fixture;
  const head = () => git('rev-parse', 'HEAD');
  const save = () => {
    const target = head();
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return { target, merged: head() };
  };
  const options = (...changes) => ({ cwd, space, job: 10, targetBranch: 'main', changes });
  return { ...fixture, head, save, options };
}

test('multi-round undo and redo use the verification gate, retaining later text edits and no original task folder', t => {
  const { cwd, read, write, git, save, head, options } = history(t);
  const original = read(source);
  const added = 'Source/New.cpp', removed = 'Source/B.cpp';
  write(source, original.replace('one', 'first'));
  write(map, 'round one');
  write(added, 'new file');
  const first = save();
  write('notes.md', 'intervening change');
  save();
  write(map, 'round two');
  unlinkSync(join(cwd, removed));
  const second = save();
  write(source, read(source).replace('five', 'later author'));
  save();
  const current = head(), args = options(second, first);
  const before = git('show-ref');
  const preview = previewReverse({ ...args, references: [
    { ticket: 20, job: 21, merged: current, files: [source, 'notes.md'] },
    { ticket: 2, job: 5, merged: first.target, files: [source] },
  ] });
  assert.deepEqual(preview.related, [{ ticket: 20, job: 21, files: [source] }]);
  assert.deepEqual(preview.conflicts, []);
  assert.deepEqual(preview.overlap, [source]);
  assert.deepEqual(preview.assets, [map]);
  assert.deepEqual(preview.removed, [added]);
  assert.equal(git('show-ref'), before);
  assert.equal(existsSync(area(cwd, space)), false);
  const undo = { ...args, id: 10, ticket: 4, ...prepareReverse({ ...args, head: preview.head, tree: preview.tree }) };
  assert.equal(git('rev-parse', undo.tip + '^{tree}'), preview.tree);
  assert.equal(undo.task.base, current);
  assert.equal(undo.task.head, undo.tip);
  assert.equal(git('rev-parse', undo.tip + '^'), current);
  assert.equal(read(source, undo.task.path), original.replace('five', 'later author'));
  assert.equal(read(map, undo.task.path), 'map');
  assert.equal(read(removed, undo.task.path), 'base\n');
  assert(!existsSync(join(undo.task.path, added)));
  assert.equal(read('notes.md', undo.task.path), 'intervening change');
  assert.equal(head(), current);
  assert.equal(read(map), 'round two');
  undo.plan = plan(undo);
  assert.throws(() => publish(undo), /验证/);
  loadVerification(undo);
  confirmVerification(undo);
  undo.evidence = undo.plan;
  const merged = publish(undo);
  retireTask(undo);
  assert(!existsSync(undo.task.path));
  assert.equal(read(map), 'map');
  const redo = prepareReverse({ ...options({ target: current, merged }), job: 11, head: merged, redo: true });
  assert.equal(git('rev-parse', redo.tip + '^{tree}'), git('rev-parse', current + '^{tree}'));
  assert.equal(git('rev-parse', redo.tip + '^'), merged);
  assert.equal(head(), merged);
  assert.equal(git('status', '--porcelain'), '');
});

test('undo uses the actual first-parent delta of a merge and refuses wrong history, duplicate and stale requests', t => {
  const { git, cwd, write, head, save, options } = history(t);
  git('switch', '-qc', 'delivery');
  write(source, 'delivery');
  const side = save();
  git('switch', '-q', 'main');
  write('notes.md', 'unrelated');
  const { merged: target } = save();
  git('merge', '--no-ff', '-qm', 'integration', 'delivery');
  const merged = head(), delivery = { target, merged };
  const args = options(delivery);
  assert.deepEqual(previewReverse(args).files, [source]);
  assert.throws(() => previewReverse(options({ target: side.merged, merged })), /不属于当前主线/);
  assert.throws(() => previewReverse(options({ target: merged, merged: target })), /不属于当前主线/);
  assert.throws(() => previewReverse(options(delivery, delivery)), /重复/);
  assert.throws(() => prepareReverse({ ...args, head: target }), /主线已变化/);
  assert.throws(() => prepareReverse({ ...args, head: merged, targetBranch: 'other' }), /切换分支/);
  assert.throws(() => prepareReverse({ ...args, head: merged, job: '../wrong' }), /任务号/);
  assert.equal(existsSync(area(cwd, space)), false);
  const undo = prepareReverse({ ...args, head: merged });
  assert.equal(git('rev-parse', undo.tip + '^{tree}'), git('rev-parse', target + '^{tree}'));
  assert.equal(head(), merged);
});

test('text conflicts, changed assets and edits to a newly added file block reversal before creating a checkout', t => {
  const { cwd, git, write, read, save, head, options } = history(t);
  const added = 'Source/Added.cpp';
  write(source, read(source).replace('one', 'first'));
  const code = save();
  write(map, 'first\ntwo\nthree\nfour\nfive\n');
  const art = save();
  write(added, 'new file\n');
  const add = save();
  write(source, read(source).replace('first', 'conflict'));
  write(map, read(map).replace('five', 'newer'));
  write(added, 'other author\n');
  save();
  const refs = git('show-ref');
  for (const [change, file] of [[code, source], [art, map], [add, added]]) {
    const args = options(change);
    const preview = previewReverse(args);
    assert.deepEqual(preview.conflicts, [file]);
    assert.equal(preview.canResolve, file === source);
    assert.throws(() => prepareReverse({ ...args, head: head() }), /存在冲突/);
  }
  assert.equal(existsSync(area(cwd, space)), false);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(read(added), 'other author\n');
});

test('a pinned preview cannot override local files, hidden index flags, merge state, or changing filters', t => {
  const { cwd, git, write, read, save, options } = history(t);
  const removed = 'Source/B.cpp';
  unlinkSync(join(cwd, removed));
  const delivery = save(), args = options(delivery);
  const { head, tree } = previewReverse(args);
  const apply = () => prepareReverse({ ...args, head, tree });
  assert.throws(() => prepareReverse({ ...args, head, tree: delivery.target }), /重新预览/);
  write('notes.md', 'my own work');
  git('add', 'notes.md');
  assert.throws(apply, /本地改动/);
  assert.equal(git('show', ':notes.md'), 'my own work');
  git('commit', '-qm', 'other change');
  git('update-index', '--assume-unchanged', 'notes.md');
  write('notes.md', 'hidden');
  assert.throws(() => previewReverse(args), /隐藏的索引项/);
  assert.equal(read('notes.md'), 'hidden');
  write('notes.md', 'my own work');
  git('update-index', '--no-assume-unchanged', 'notes.md');
  write('.git/info/exclude', '/' + removed + '\n');
  write(removed, 'untracked private copy');
  assert.throws(() => previewReverse(args), /同名文件/);
  assert.equal(read(removed), 'untracked private copy');
  unlinkSync(join(cwd, removed));
  write('.git/info/attributes', removed + ' filter=custom\n');
  assert.throws(() => previewReverse(args), /外部过滤器/);
  write('.git/MERGE_HEAD', delivery.target + '\n');
  assert.throws(() => previewReverse(args), /Git 操作尚未结束/);
  assert.equal(existsSync(area(cwd, space)), false);
});

test('Git metadata and the built-in union driver never silently combine conflicting text', t => {
  const { cwd, write, save, options, read } = history(t);
  write('.gitattributes', source + ' merge=union\n');
  const metadata = save();
  assert.throws(() => previewReverse(options(metadata)), /元数据/);
  write(source, read(source).replace('one', 'first'));
  const code = save();
  write(source, read(source).replace('first', 'other writer'));
  save();
  const args = options(code);
  const { head, tree, conflicts } = previewReverse(args);
  assert.equal(tree, null);
  assert.deepEqual(conflicts, [source]);
  assert.throws(() => prepareReverse({ ...args, head }), /存在冲突/);
  assert.equal(existsSync(area(cwd, space)), false);
});
