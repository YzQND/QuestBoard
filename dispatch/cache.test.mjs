import assert from 'node:assert/strict';
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { formatCenterMessage } from '../public/center-messages.js';
import test from 'node:test';
import { cleanTaskCache } from './cache.mjs';
import { checkCacheBatches } from './checkout-access.mjs';
import { cacheOutcome } from './workshop.mjs';
import { repo } from './fixture.mjs';
import { loadVerification, openTask } from './worktrees.mjs';
import { work } from './worker.mjs';

test('preflight scales its time budget, checks all 4,173 paths and stops on a late timeout', () => {
  const paths = Array.from({ length: 4173 }, (_, i) => 'Intermediate/Build/' + i + '.cpp.obj');
  const calls = [];
  function probe(batch, timeout) {
    calls.push({ batch, timeout });
    return { status: 0, stdout: '0\r\n'.repeat(batch.length) };
  }
  checkCacheBatches(paths, 0, probe);
  assert.equal(calls.length, 9);
  assert.deepEqual(calls.flatMap(call => call.batch), paths);
  assert.ok(calls[0].timeout > calls.at(-1).timeout);
  const first = calls[0].timeout;
  assert.throws(() => checkCacheBatches(paths, 1, (batch, timeout) => {
    if (batch.length < 512) return { error: { code: 'ETIMEDOUT' }, stdout: '0\n0\n', stderr: 'private' };
    assert.ok(timeout > first && timeout <= 90000);
    return probe(batch, timeout);
  }), e => e.recovery === 'retry' && /9\/9 批超时.*2\/77/.test(e.message) && !e.message.includes('private'));
});

test('cache probes report specific permanent failures and retry only transient access errors', () => {
  const run = (response, pattern, recovery) => assert.throws(
    () => checkCacheBatches(['文件.pch', 'other.pch'], 0, () => ({ status: 0, ...response })),
    e => e.recovery === recovery && pattern.test(e.message) && !e.message.includes('private'));
  run({ stdout: '0\n32\n' }, /占用.*Win32 32.*other/, 'retry');
  run({ stdout: '33\n0\n' }, /锁定.*33.*文件/, 'retry');
  run({ stdout: '32\nreadonly\n' }, /只读.*other/);
  run({ stdout: '5\n0\n' }, /拒绝.*Win32 5.*文件/);
  run({ stdout: '0\n206\n' }, /路径过长.*206/);
  run({ stdout: '0\n' }, /返回异常/);
  run({ stdout: '0\nprivate\n' }, /返回异常/);
  run({ error: { code: 'ENOENT' }, stderr: 'private' }, /PowerShell ENOENT/);
});

test('cleanup retry deadlines are bounded, accumulate partial counts and preserve the last cause', () => {
  const start = { state: 'pending', requestedAt: 10 };
  const blocked = { state: 'skipped', reason: '缓存文件被占用', retryable: true };
  let entry = start;
  for (const [i, seconds] of [5, 15, 45].entries()) {
    const now = entry.retryAt ?? 100;
    entry = cacheOutcome(entry, blocked, now);
    assert.equal(entry.retries, i + 1);
    assert.equal(entry.state, 'pending');
    assert.equal(entry.retryAt, now + seconds * 1000);
    assert.equal(entry.finishedAt, undefined);
  }
  const stopped = cacheOutcome(entry, blocked, entry.retryAt);
  assert.equal(stopped.state, 'skipped');
  assert.equal(stopped.retryAt, undefined);
  assert.match(stopped.message, /重试已用尽.*占用/);
  assert.match(formatCenterMessage(stopped.message), /retry limit reached.*Cache file in use/);
  const timeout = { ...blocked, reason: '缓存检查第 9/9 批超时（16 秒，本批已返回 2/77）' };
  assert.match(formatCenterMessage(cacheOutcome(start, timeout, 200).message), /Retry.*batch 9\/9.*16s.*2\/77/);
  const partial = cacheOutcome(start, { ...blocked, state: 'partial', files: 1, bytes: 8 }, 200);
  const saved = cacheOutcome(partial, { state: 'done', files: 2, bytes: 12 }, partial.retryAt);
  assert.equal(saved.message, '已清理 3 个缓存文件，合计 20 字节');
  assert.equal(saved.lastFailure.reason, blocked.reason);
  const symbols = cacheOutcome(start, { ...blocked, state: 'partial', files: 1, pdbFiles: 1, bytes: 8 }, 200);
  const retried = cacheOutcome(symbols, { state: 'done', files: 2, pdbFiles: 1, bytes: 12 }, symbols.retryAt);
  assert.equal(retried.pdbFiles, 2);
  assert.equal(formatCenterMessage(retried.message), '3 files removed (2 .pdb) · 20 bytes');
  const changed = cacheOutcome(partial, { state: 'skipped', reason: '工作区已变化' }, partial.retryAt);
  assert.equal(changed.state, 'partial');
  assert.equal(changed.retryAt, undefined);
  assert.match(changed.message, /已清理 1 .*工作区已变化/);
});

const binary = 'Intermediate/Build/Win64/SharedPCH.h.pch';
const object = 'Plugins/树木/Intermediate/Build/Win64/Module.Health.cpp.obj';
const data = 'Saved/QA/DDC/Content/5/8/a.udd';
const game = 'Binaries/Win64/UnrealEditor-Gameplay';
const plugin = 'Plugins/树木/Binaries/Win64/UnrealEditor-Tree';
const rules = 'Intermediate/Build/BuildRules/小城ModuleRules';
const project = (t, ignore = 'Saved/\nIntermediate/\nDerivedDataCache/\nBinaries/\n') => {
  const r = repo(t);
  const base = { cwd: r.cwd, space: '1234567890abcdef', standards: [] };
  r.write('小城.uproject', '{}');
  r.write('.gitignore', ignore);
  r.write('Source/Gameplay/Gameplay.Build.cs', 'rules');
  r.write('Source/NoDll/NoDll.Build.cs', 'rules');
  r.write('Source/ThirdParty/Vendor/Vendor.Build.cs', 'rules');
  r.write('Plugins/树木/树木.uplugin', '{}');
  r.write('Plugins/树木/Source/Runtime/Tree/Tree.Build.cs', 'rules');
  r.write('Plugins/树木/Source/Runtime/Tree/M.cpp', 'source');
  r.write('Plugins/Precompiled/Precompiled.uplugin', '{}');
  r.write('Plugins/Precompiled/Source/Pack/Pack.Build.cs', 'rules');
  r.git('add', '.');
  r.git('commit', '-qm', 'cache setup');
  const create = job => {
    const task = openTask({ ...base, job });
    return { ...base, task, job, state: 'empty', tip: task.head };
  };
  const v = create(1);
  const put = (path, content = 'keep') => r.write(path, content, v.task.path);
  const file = path => join(v.task.path, path);
  return { ...r, v, put, file, create };
};

test('accepted UE cleanup removes only known generated files in its own linked checkout', async t => {
  const { v, write, put, git, create, file, read } = project(t);
  const verify = loadVerification({ ...v, plan: { candidate: v.tip, target: v.tip } });
  const other = create(2);
  for (const dir of [v.cwd, verify, other.task.path]) write(binary, 'other', dir);
  const caches = [binary, object, data, game + '.pdb', plugin + '.pdb', rules + '.pdb',
    'DerivedDataCache/Content/3/file.udd',
    'Intermediate/CachedAssetRegistry/CachedAssetRegistry_0_E91.bin', 'Saved/QA/DDC/TestData/1/TestData_4kb.dat'];
  for (const item of caches) put(item, '1234');
  const retained = ['Saved/QA/效果.png', 'Saved/QA/DDC/check.webp', 'Saved/Autosaves/Map.umap',
    'Saved/QA/evidence.mp4', 'Binaries/Win64/Plugin.dll', 'Intermediate/Build/artist.obj',
    'Intermediate/Build/notes.cpp', 'Intermediate/Build/original.uasset', 'Intermediate/todo.txt',
    game + '.dll', plugin + '.dll', rules + '.dll', 'Binaries/Win64/UnrealEditor.modules', 'Binaries/Win64/notes.pdb',
    'Binaries/Win64/UnrealEditor-NoDll.pdb', 'Saved/QA/UnrealEditor-Gameplay.pdb',
    'Plugins/Precompiled/Intermediate/Build/Pack.cpp.obj'];
  for (const base of ['Binaries/Win64/UnrealEditor-Tree', 'Binaries/Win64/UnrealEditor-Vendor',
    'Binaries/Win64/ThirdParty/UnrealEditor-Gameplay', 'Intermediate/Build/BuildRules/OtherModuleRules',
    'Plugins/树木/Intermediate/Build/BuildRules/小城ModuleRules',
    'Plugins/Precompiled/Binaries/Win64/UnrealEditor-Pack']) retained.push(base + '.dll', base + '.pdb');
  for (const path of retained) put(path);
  // Even a tracked Unreal descriptor must not opt another engine into cleanup.
  for (const engineProfile of ['generic', 'godot', 'unity']) {
    const protectedResult = await work('cleanTaskCache', { ...v, engineProfile }, () => assert.fail('unexpected cache approval'));
    assert.equal(protectedResult.files, 0);
    for (const path of caches) assert.equal(read(path, v.task.path), '1234');
  }
  let count = 0;
  const result = await work('cleanTaskCache', v, () => ++count === 1);
  assert.deepEqual(result, { state: 'done', files: caches.length, pdbFiles: 3, bytes: 4 * caches.length });
  assert.equal(count, 1);
  for (const path of caches) assert.equal(existsSync(file(path)), false);
  for (const path of retained) assert.equal(read(path, v.task.path), 'keep');
  for (const dir of [v.cwd, verify, other.task.path]) assert.equal(read(binary, dir), 'other');
  assert.equal(git('rev-parse', v.task.name), v.tip);
  assert.equal(git('rev-parse', 'HEAD'), v.tip);
  assert.equal(git('status', '--porcelain'), '');
  unlinkSync(file(rules + '.dll'));
  put(rules + '.pdb', 'orphan');
  assert.deepEqual(await cleanTaskCache(v, () => assert.fail()), { state: 'done', files: 0, bytes: 0 });
  assert.equal(read(rules + '.pdb', v.task.path), 'orphan');
});

test('a rebuilt module protects its debug symbols even after cleanup preflight', async t => {
  const { v, put, read } = project(t);
  put(game + '.dll', 'module');
  put(game + '.pdb', 'symbols');
  const result = await cleanTaskCache(v, () => {
    put(game + '.dll', 'rebuilt module');
    return true;
  });
  assert.equal(result.state, 'skipped');
  assert.equal(result.files, 0);
  assert.equal(read(game + '.dll', v.task.path), 'rebuilt module');
  assert.equal(read(game + '.pdb', v.task.path), 'symbols');
});

test('no approval, changed files, user edits or wrong workspace identity leave files untouched', async t => {
  const { v, put, file, create } = project(t);
  const other = create(2);
  put(binary);
  const yes = () => true;
  for (const changes of [{ task: { ...v.task, path: v.cwd } }, { task: { ...v.task, path: other.task.path } },
    { tip: 'a'.repeat(40) }, { state: 'editing' }]) {
    assert.equal((await cleanTaskCache({ ...v, ...changes }, yes)).state, 'skipped');
  }
  assert.equal(await work('cleanTaskCache', v, () => false), null);
  assert.equal(readFileSync(file(binary), 'utf8'), 'keep');
  const changed = await cleanTaskCache(v, () => { put(binary, 'changed since scan'); return true; });
  assert.equal(changed.state, 'skipped');
  put('notes.md', 'uncommitted human edit');
  const dirty = await cleanTaskCache(v, yes);
  assert.equal(dirty.state, 'skipped');
  assert.match(dirty.reason, /本地修改/);
  assert.equal(readFileSync(file(binary), 'utf8'), 'changed since scan');
});

test('linked files, directory junctions and ignored nested repositories fail closed', async t => {
  const { v, put, file, write, read } = project(t);
  const outside = join(v.cwd, 'Saved', 'outside');
  write('Saved/outside/a.udd', 'important');
  put(binary);
  mkdirSync(file('Saved/QA'), { recursive: true });
  const link = file('Saved/QA/DDC');
  symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  const blocked = async () => {
    assert.equal((await cleanTaskCache(v, () => assert.fail('must not reach deletion'))).state, 'skipped');
    assert.equal(read('Saved/outside/a.udd'), 'important');
    assert.equal(read(binary, v.task.path), 'keep');
  };
  await blocked();
  unlinkSync(link);
  const hardlink = file('Intermediate/Build/other.pch');
  linkSync(join(outside, 'a.udd'), hardlink);
  await blocked();
  unlinkSync(hardlink);
  put('Intermediate/Build/.git', 'gitdir: elsewhere');
  await blocked();
});

test('even ignored cache folders with a tracked file stay intact', async t => {
  const { v, put, write, git, create, read } = project(t);
  write(binary, 'tracked');
  write(game + '.pdb', 'tracked symbols');
  git('add', '-f', binary, game + '.pdb');
  git('commit', '-qm', 'pinned input');
  const second = create(2);
  write('Intermediate/Build/another.h.pch', 'unknown', second.task.path);
  write(game + '.dll', 'module', second.task.path);
  const check = await cleanTaskCache(second, () => assert.fail());
  assert.equal(check.files, 0);
  assert.equal(read(binary, second.task.path), 'tracked');
  assert.equal(read(game + '.pdb', second.task.path), 'tracked symbols');
  assert.equal(read('Intermediate/Build/another.h.pch', second.task.path), 'unknown');
  put(binary);
  assert.equal((await cleanTaskCache(v, () => true)).files, 1);
});

test('a read-only cache file is not retried and leaves other files in place', { skip: process.platform !== 'win32' }, async t => {
  const { v, put, file } = project(t);
  put(binary);
  put(data);
  chmodSync(file(data), 0o444);
  try {
    const result = await cleanTaskCache(v, () => assert.fail('read-only file cannot be approved'));
    assert.equal(result.state, 'skipped');
    assert.match(result.reason, /只读.*a\.udd/);
    assert.ok(!result.retryable);
    assert.ok(existsSync(file(binary)));
    assert.ok(existsSync(file(data)));
  } finally { chmodSync(file(data), 0o644); }
});

test('a Windows reader of one cache file protects the whole batch', { skip: process.platform !== 'win32' }, async t => {
  const { v, put, file } = project(t);
  put(binary);
  put(data);
  const fd = openSync(file(data), 'r');
  try {
    const result = await cleanTaskCache(v, () => assert.fail('locked cache cannot be approved'));
    assert.equal(result.state, 'skipped');
    assert.match(result.reason, /占用.*Win32 32.*a\.udd/);
    assert.equal(result.retryable, true);
    assert.match(formatCenterMessage(result.reason), /Cache file in use.*Win32 32.*a\.udd/);
    assert.equal(existsSync(file(binary)), true);
    assert.equal(existsSync(file(data)), true);
  } finally { closeSync(fd); }
});
