import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, existsSync, mkdirSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { repo } from './fixture.mjs';
import { startPhase, endPhase } from './isolated.mjs';
import { beginGit, commitGit } from './git.mjs';
import { inspect, openTask, plan, loadVerification, confirmVerification, publish, retireTask } from './worktrees.mjs';
import { scanFiles, openFile, saveFile, commitFiles, folderFiles } from './files.mjs';

test('a conflicting or unaccounted edit never advances the worktree or replaces a local file', t => {
  const { cwd, write, read, git } = repo(t);
  const map = 'Content/L.umap', source = 'Source/A.cpp', script = 'Tools/Water.py';
  const task = openTask({ cwd, space: '0123456789abcdef', job: 1, standards: [] });
  const version = { task, files: [] };
  const job = { cwd, dynamic: true, phase: 1, paths: [source, script], standards: [] };
  const { git: initial } = startPhase({ job, version });
  write(script, 'new script', task.path);
  write(source, 'original edit', task.path);
  const { git: last } = endPhase({ job, version, last: initial });
  const advance = () => startPhase({ job: { ...job, phase: 2, paths: [map], ue: true }, version, last });
  const commit = () => { git('add', '.'); git('commit', '-qm', 'update'); };
  write(map, 'new map');
  write('.gitignore', 'Saved/\nTools/\n');
  commit();
  assert.throws(advance, /忽略规则.*Water\.py/);
  write('.gitignore', 'Saved/\n');
  write(source, 'other author');
  commit();
  assert.throws(advance, /冲突.*A\.cpp/);
  write(source, 'external edit', task.path);
  assert.throws(advance, /未获授权/);
  assert.equal(git('-C', task.path, 'rev-parse', 'HEAD'), task.head);
  assert.equal(read(map, task.path), 'map');
  assert.equal(read(source, task.path), 'external edit');
  assert.equal(read(script, task.path), 'new script');
  assert.equal(read(source), 'other author');
});

test('two worktrees edit one cpp while a reusable verification checkout sees only a frozen combination', t => {
  const { cwd, git, write, read } = repo(t);
  const params = { cwd, space: '0123456789abcdef', standards: [] };
  const before = inspect(params);
  const a = openTask({ ...params, job: 1 });
  const b = openTask({ ...params, job: 2 });
  const file = 'Source/A.cpp';
  const first = read(file).replace('one', 'A');
  const second = read(file).replace('five', 'B');
  const submit = task => {
    assert.throws(() => beginGit(task.path), /普通 Git/);
    const base = { head: task.head, branch: task.name, dirty: [] };
    return commitGit(task.path, base, [file], 'work', { origin: cwd });
  };
  const context = (task, id) => ({ ...params, task, tip: submit(task), files: [file], id, ticket: id });
  write(file, first, a.path);
  write(file, 'B half-written', b.path);
  const va = context(a, 1);
  va.plan = plan(va);
  const path = loadVerification(va);
  assert.equal(read(file, path), first);
  assert.equal(git('rev-parse', 'HEAD'), before.head);
  assert.throws(() => publish(va), /验证/);
  confirmVerification(va);
  va.evidence = va.plan;
  write('local.txt', 'human');
  assert.throws(() => publish(va), /本地改动/);
  assert.equal(read('local.txt'), 'human');
  unlinkSync(join(cwd, 'local.txt'));
  assert.equal(publish(va), va.plan.candidate);
  assert.equal(read(file), first);
  write(file, second, b.path);
  const vb = context(b, 2);
  vb.plan = plan(vb);
  assert.equal(vb.plan.target, va.tip);
  assert.notEqual(vb.plan.candidate, vb.tip);
  assert.equal(loadVerification(vb), path);
  assert.equal(read(file, path), first.replace('five', 'B'));
  write(file, 'bad change', path);
  assert.throws(() => confirmVerification(vb), /验证目录/);
  write(file, first.replace('five', 'B'), path);
  confirmVerification(vb);
  vb.evidence = vb.plan;
  assert.equal(publish(vb), vb.plan.candidate);
  assert.equal(read(file), first.replace('five', 'B'));
  assert.equal(git('status', '--porcelain'), '');
});

test('publication checks ignored collisions and read-only deletions before writing any files', t => {
  const { cwd, git, write, read } = repo(t);
  const args = { cwd, space: '0123456789abcdef', job: 27, standards: [] };
  const task = openTask(args);
  const added = 'Source/New.cpp', removed = 'Content/L.umap';
  write(added, 'new file', task.path);
  unlinkSync(join(task.path, removed));
  const files = [added, removed];
  const tip = commitGit(task.path, { head: task.head, branch: task.name, dirty: [] }, files, 'update', { origin: cwd });
  const v = { ...args, task, tip, files, id: 27, ticket: 27 };
  v.plan = plan(v);
  v.evidence = v.plan;
  write('.git/info/exclude', '/' + added + '\n');
  write(added, 'local file');
  assert.equal(git('status', '--porcelain'), '');
  assert.throws(() => publish(v), /同名文件/);
  assert.equal(read(added), 'local file');
  assert.equal(read(removed), 'map');
  unlinkSync(join(cwd, added));
  if (process.platform === 'win32') {
    chmodSync(join(cwd, removed), 0o444);
    try {
      assert.throws(() => publish(v), /L\.umap.*未写入.*只读/);
      assert.equal(git('rev-parse', 'HEAD'), v.plan.target);
      assert(!existsSync(join(cwd, added)));
      assert.equal(read(removed), 'map');
    } finally {
      chmodSync(join(cwd, removed), 0o666);
    }
  }
  assert.equal(publish(v), v.plan.candidate);
  assert.equal(publish(v), v.plan.candidate);
  assert.equal(read(added), 'new file');
  assert(!existsSync(join(cwd, removed)));
  assert.equal(git('status', '--porcelain'), '');
});

test('concurrent add/add and delete/modify changes keep both commits, binary divergence never produces a text fix', t => {
  const { cwd, git, write, read } = repo(t);
  const p = { cwd, space: 'fedcba9876543210', standards: [] };
  const edit = 'Source/A.cpp', add = 'Source/C.cpp', map = 'Content/L.umap';
  const code = openTask({ ...p, job: 1 });
  const art = openTask({ ...p, job: 2 });
  const freeze = (task, files, id) => ({ ...p, task, files, id, ticket: id, tip: commitGit(task.path,
    { head: task.head, branch: task.name, dirty: [] }, files, 'private', { origin: cwd }) });
  write(edit, 'incoming edit\n', code.path);
  write(add, 'new incoming\n', code.path);
  write(map, 'new map', art.path);
  const a = freeze(code, [edit, add], 1);
  const b = freeze(art, [map], 2);
  unlinkSync(join(cwd, edit));
  write(add, 'same path added on main\n');
  write(map, 'producer');
  git('add', '-A');
  git('commit', '-qm', 'manual');
  const head = git('rev-parse', 'HEAD');
  const result = plan(a);
  assert.deepEqual(new Set(result.conflicts), new Set([edit, add]));
  assert.equal(git('rev-parse', result.candidate + '^1'), head);
  assert.equal(git('rev-parse', result.candidate + '^2'), a.tip);
  assert.throws(() => publish({ ...a, plan: result, evidence: result }), /验证/);
  assert.throws(() => plan(b), /二进制资产/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(read(map), 'producer');
  assert.equal(read(map, art.path), 'new map');
  assert.equal(read(add), 'same path added on main\n');
  assert.equal(git('status', '--porcelain'), '');
});

test('human files reject stale changes, metadata, links and locks and submit only explicit files', t => {
  const { cwd, dir, read, write, git } = repo(t);
  const base = { cwd, locks: [], path: 'notes.md' };
  const doc = openFile(base);
  assert.equal(doc.text, '人工\r\n');
  const args = { ...base, text: '新内容\n', version: doc.version };
  assert.throws(() => saveFile({ ...args, locks: [{ path: 'NOTES.md', ticket: 3 }] }), /占用/);
  saveFile(args);
  assert.equal(read(base.path), '\uFEFF新内容\r\n');
  assert.throws(() => saveFile(args), /已更新/);
  saveFile({ ...base, path: 'Source/玩家.cpp', text: 'a', version: null });
  assert.equal(read('Source/玩家.cpp'), 'a');
  assert.throws(() => saveFile({ ...base, path: 'Source/玩家.cpp', text: 'b', version: null }), /已存在/);
  mkdirSync(join(dir, 'outside'));
  symlinkSync(join(dir, 'outside'), join(cwd, 'link'), 'junction');
  for (const path of ['../outside/o.md', 'link/o.md', '.git/new.txt', 'Content/L.umap', '.env', 'Saved/hidden.txt']) {
    assert.throws(() => saveFile({ ...base, path, text: 'bad', version: null }));
  }
  assert.equal(existsSync(join(dir, 'outside/o.md')), false);
  unlinkSync(join(cwd, 'link'));
  assert(!folderFiles({ cwd }).entries.some(e => e.name === '.git'));
  write('Source/B.cpp', 'staged');
  git('add', 'Source/B.cpp');
  write('Source/B.cpp', 'unstaged');
  const { head, branch, changes } = scanFiles(base);
  assert.equal(changes.find(c => c.path === 'Source/B.cpp').staged, true);
  const chosen = changes.filter(c => c.path === 'notes.md');
  const payload = { ...base, head, branch, files: chosen, message: '手动' };
  assert.throws(() => commitFiles({ ...payload, branch: 'another' }), /分支/);
  write('notes.md', 'new again');
  assert.throws(() => commitFiles(payload), /勾选后/);
  const { commit } = commitFiles({ ...payload, files: scanFiles(base).changes.filter(c => c.path === 'notes.md') });
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('show', ':Source/B.cpp'), 'staged');
  assert.equal(read('Source/B.cpp'), 'unstaged');
  assert.equal(git('show', 'HEAD:notes.md'), 'new again');
});

test('reclaim only clean private worktrees, never ignored data, junction targets or the branch', t => {
  const { cwd, dir, git, write, read } = repo(t);
  const args = { cwd, space: '0000000011111111', job: 3, standards: [] };
  const task = openTask(args);
  const payload = { ...args, task };
  assert.throws(() => retireTask({ ...payload, task: { ...task, path: cwd } }), /禁止/);
  write('Saved/data.txt', 'ignored backup', task.path);
  assert.throws(() => retireTask(payload), /忽略/);
  assert.equal(read('Saved/data.txt', task.path), 'ignored backup');
  unlinkSync(join(task.path, 'Saved/data.txt'));
  const target = join(dir, 'originals');
  write('important.txt', 'keep', target);
  const link = join(task.path, 'Saved', 'outside');
  symlinkSync(target, link, 'junction');
  assert.throws(() => retireTask(payload), /忽略|链接/);
  assert.equal(read('important.txt', target), 'keep');
  unlinkSync(link);
  // Git also reports the empty ignored directory itself.
  rmdirSync(join(task.path, 'Saved'));
  assert.equal(retireTask(payload).branch, task.name);
  assert.equal(existsSync(task.path), false);
  assert.equal(git('rev-parse', 'refs/heads/' + task.name), task.head);
  assert.equal(read('important.txt', target), 'keep');
  assert.equal(git('status', '--porcelain'), '');
});
