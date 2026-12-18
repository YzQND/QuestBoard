import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve, win32 } from 'node:path';
import test from 'node:test';
import { conflict, scopes, workspace } from './resources.mjs';

const bad = { status: 400 };
function fixture(t) {
  const base = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(base, 'questboard-scopes-'));
  t.after(() => {
    assert.equal(dirname(root), base);
    assert.equal(realpathSync.native(root), root);
    rmSync(root, { recursive: true });
  });
  mkdirSync(join(root, 'Content'));
  writeFileSync(join(root, 'Content', 'file.txt'), 'test');
  return root;
}

test('workspaces must be real project folders independent of QuestBoard', t => {
  const root = fixture(t);
  assert.equal(workspace(root), root);
  const repo = resolve(import.meta.dirname, '..');
  for (const value of [
    '', undefined, 'relative', 'C:relative', join(root, 'missing'), join(root, 'Content', 'file.txt'),
    parse(root).root, dirname(repo), repo, import.meta.dirname,
  ]) assert.throws(() => workspace(value), bad);
});

test('relative scopes allow new paths, reject traversal, devices and ambiguous names', t => {
  const root = fixture(t);
  assert.deepEqual(scopes(root, []), []);
  assert.deepEqual(scopes(root, [
    'Content\\file.txt', './Content//file.txt', 'Source/UI/', '关卡/新场景',
  ]), ['Content/file.txt', 'Source/UI', '关卡/新场景']);
  for (const path of [
    undefined, '', '.', '..', 'a/..', 'new\\..\\file', '../outside', 'X:foo', win32.join('X:', win32.sep, 'foo').replaceAll('\\', '/'), '\\server',
    '/outside', 'a/*', 'a?.txt', 'file[0]', 'a:ads', 'New/con.txt', 'COM2', 'LPT³.txt', 'aux .txt',
    'nul', 'abc.', 'abc ', 'a\nb', 'Content/file.txt/nested',
  ]) assert.throws(() => scopes(root, [path]), bad);
  assert.throws(() => scopes(root, 'file'), bad);
  assert.throws(() => scopes(root, Array(33).fill('file')), bad);
});

test('junctions cannot bypass locks, including when added after queuing', t => {
  const root = fixture(t);
  const alias = join(root, 'Alias');
  const paths = scopes(root, ['Alias/not-created.txt']);
  symlinkSync(join(root, 'Content'), alias, 'junction');
  assert.equal(workspace(alias), join(root, 'Content'));
  assert.throws(() => scopes(root, paths), bad);
  assert.throws(() => scopes(root, ['Alias']), bad);
});

test('UE is global, resource locks use segment boundaries even across nested workspace roots', () => {
  const base = win32.join('X:', win32.sep, 'Example', 'Project');
  const job = { cwd: base + win32.sep, project: 1, paths: ['Content/Maps'], ue: true };
  const other = { cwd: base.toLowerCase().replaceAll('\\', '/') + '/content', project: 2, paths: ['maps\\island.umap'] };
  assert.ok(conflict(job, other));
  assert.ok(conflict(other, job));
  assert.equal(conflict(job, { ...other, paths: ['MapsBackup'] }), '');
  assert.equal(conflict(job, { ...other, cwd: base + '2' }), '');
  assert.ok(conflict(job, { ...other, paths: [] }));
  assert.ok(conflict(job, { cwd: 'Other', ue: true }));
  assert.ok(conflict(job, { project: 1 }));
  assert.equal(conflict(job, { project: 2 }), '');
});
