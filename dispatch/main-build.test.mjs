import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { key } from './paths.mjs';
import { repo } from './fixture.mjs';
import { buildMain, loadBuilders, needsMainBuild } from './main-build.mjs';

test('post-merge compilation uses the real delta, including changes from repairs', () => {
  const needed = (file, engineProfile = 'auto') => needsMainBuild({ engineProfile, files: ['notes.md'], plan: { delta: [file] } });
  for (const file of ['Source/Game/a.cpp', 'Source/GameEditor.Target.cs', 'Plugins/Foo/Source/Bar/X.h',
    'Source/Game/Game.Build.cs', 'Test.uproject', 'Plugins/Foo/Foo.uplugin']) assert.ok(needed(file), file);
  for (const file of ['Content/L.umap', 'Content/MI.uasset', 'docs/Test.cpp', 'Source/notes.md']) assert.ok(!needed(file), file);
  for (const profile of ['godot', 'unity', 'generic']) assert.ok(!needed('Source/native.cpp', profile));
});

test('main builds require trusted configuration and the exact clean main checkout', t => {
  const r = repo(t);
  const file = join(r.dir, 'builders.json');
  const configure = entries => r.write('builders.json', JSON.stringify(entries), r.dir);
  assert.equal(loadBuilders(file).size, 0);
  const entry = { project: r.cwd, program: process.execPath, args: ['-e', 'process.exit(66)'] };
  for (const patch of [{ project: '.' }, { program: 'build.cmd' }, { args: 'text' }, { args: [false] }]) {
    configure([{ ...entry, ...patch }]);
    assert.throws(() => loadBuilders(file), /无效/);
  }
  configure([entry, entry]);
  assert.throws(() => loadBuilders(file), /无效/);
  configure([entry]);
  const builder = loadBuilders(file).get(key(r.cwd));
  const v = { cwd: r.cwd, commit: r.git('rev-parse', 'HEAD'), branch: 'main', ticket: 7 };
  assert.equal(buildMain({ ...v, builder }), null);
  r.write('Game.uproject', '{}');
  r.git('add', 'Game.uproject');
  r.git('commit', '-qm', 'UE fixture');
  assert.equal(buildMain({ ...v, builder }).code, null);
  v.commit = r.git('rev-parse', 'HEAD');
  assert.equal(buildMain(v).state, 'unconfigured');
  assert.equal(buildMain({ ...v, builder }).code, 66);
  r.write('Source/A.cpp', 'in progress');
  assert.match(buildMain({ ...v, builder }).message, /工作目录/);
  assert.equal(r.read('Source/A.cpp'), 'in progress');
});

test('retrying a failed main build requires the recorded branch and verifies which merges it covers', t => {
  const r = repo(t);
  r.write('Game.uproject', '{}');
  r.git('add', 'Game.uproject');
  r.git('commit', '-qm', 'UE fixture');
  const commit = r.git('rev-parse', 'HEAD');
  r.git('switch', '-qc', 'other');
  r.git('commit', '--allow-empty', '-qm', 'unrelated');
  const other = r.git('rev-parse', 'HEAD');
  const retry = {
    cwd: r.cwd, ticket: 1, branch: 'main', commit, retry: true, pending: [commit, other],
    builder: { program: process.execPath, args: ['-e', 'process.exit(0)'] },
  };
  assert.equal(buildMain(retry).state, 'failed');
  r.git('switch', '-q', 'main');
  r.git('commit', '--allow-empty', '-qm', 'fix');
  assert.match(buildMain({ ...retry, commit: other }).message, /不包含/);
  const result = buildMain(retry);
  assert.equal(result.state, 'succeeded');
  assert.equal(result.commit, r.git('rev-parse', 'HEAD'));
  assert.deepEqual(result.covered, [commit]);
  r.write('Source/A.cpp', 'local');
  assert.equal(buildMain(retry).state, 'failed');
  assert.equal(r.read('Source/A.cpp'), 'local');
});
