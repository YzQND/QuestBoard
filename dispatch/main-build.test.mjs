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

test('main builds require trusted configuration and the exact clean main checkout', async t => {
  const r = repo(t);
  const file = join(r.dir, 'builders.json');
  const configure = entries => r.write('builders.json', JSON.stringify(entries), r.dir);
  assert.equal(loadBuilders(file).size, 0);
  const entry = { project: r.cwd, program: process.execPath, args: ['-e', 'process.exit(66)'] };
  for (const patch of [{ project: '.' }, { program: 'build.cmd' }, { args: 'text' }, { args: [false] },
    { timeoutSeconds: 0 }, { timeoutSeconds: 1.2 }, { timeoutSeconds: 2147484 }]) {
    configure([{ ...entry, ...patch }]);
    assert.throws(() => loadBuilders(file), /无效/);
  }
  configure([entry, entry]);
  assert.throws(() => loadBuilders(file), /无效/);
  configure([entry]);
  const builder = loadBuilders(file).get(key(r.cwd));
  assert.equal(builder.timeoutSeconds, 1800);
  const v = { cwd: r.cwd, commit: r.git('rev-parse', 'HEAD'), branch: 'main', ticket: 7 };
  assert.equal(await buildMain({ ...v, builder }), null);
  r.write('Game.uproject', '{}');
  r.git('add', 'Game.uproject');
  r.git('commit', '-qm', 'UE fixture');
  assert.equal((await buildMain({ ...v, builder })).code, null);
  v.commit = r.git('rev-parse', 'HEAD');
  assert.equal((await buildMain(v)).state, 'unconfigured');
  assert.equal((await buildMain({ ...v, builder })).code, 66);
  r.write('Source/A.cpp', 'in progress');
  assert.match((await buildMain({ ...v, builder })).message, /工作目录/);
  assert.equal(r.read('Source/A.cpp'), 'in progress');
});

test('retrying a failed main build requires the recorded branch and verifies which merges it covers', async t => {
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
  assert.equal((await buildMain(retry)).state, 'failed');
  r.git('switch', '-q', 'main');
  r.git('commit', '--allow-empty', '-qm', 'fix');
  assert.match((await buildMain({ ...retry, commit: other })).message, /不包含/);
  const result = await buildMain(retry);
  assert.equal(result.state, 'succeeded');
  assert.equal(result.commit, r.git('rev-parse', 'HEAD'));
  assert.deepEqual(result.covered, [commit]);
  r.write('Source/A.cpp', 'local');
  assert.equal((await buildMain(retry)).state, 'failed');
  assert.equal(r.read('Source/A.cpp'), 'local');
});

test('main build timeout stops nested compiler processes before returning a retryable failure', async t => {
  const r = repo(t);
  r.write('Game.uproject', '{}');
  r.git('add', 'Game.uproject');
  r.git('commit', '-qm', 'UE fixture');
  // The nested compiler owns the output pipe, so killing just the wrapper would leave it open.
  const compiler = "require('node:fs').writeFileSync('started',process.env.QB_CANDIDATE);setTimeout(()=>{},15000)";
  const wrapper = "require('node:child_process').spawn(process.execPath,['-e'," + JSON.stringify(compiler) +
    "],{stdio:'inherit',windowsHide:true})";
  r.write('builders.json', JSON.stringify([{ project: r.cwd, program: process.execPath,
    args: ['-e', wrapper], timeoutSeconds: 2 }]), r.dir);
  const builder = loadBuilders(join(r.dir, 'builders.json')).get(key(r.cwd));
  const commit = r.git('rev-parse', 'HEAD');
  const result = await buildMain({ cwd: r.cwd, commit, branch: 'main', ticket: 7, builder });
  assert.equal(r.read('started'), commit);
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'ETIMEDOUT');
  assert.equal(result.uncertain, false);
  assert.equal(r.git('rev-parse', 'HEAD'), commit);
});
