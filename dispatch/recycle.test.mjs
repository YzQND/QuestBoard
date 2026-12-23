import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, readdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { repo } from './fixture.mjs';
import { recyclePolicy, recycleTask } from './recycle.mjs';
import { area, openTask } from './worktrees.mjs';
import { work } from './worker.mjs';

function setup(t) {
  const r = repo(t);
  const options = { cwd: r.cwd, space: '1234567890abcdef', standards: [] };
  r.write('Demo.uproject', '{}');
  r.write('Source/Demo/Demo.Build.cs', 'module');
  r.write('Plugins/Water/Water.uplugin', '{}');
  r.write('Plugins/Water/Source/Water/Water.Build.cs', 'rules');
  r.write('Plugins/Water/Source/Water/Water.cpp', 'source');
  r.write('.gitignore', 'Saved/\nBinaries/\nIntermediate/\nDerivedDataCache/\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'setup');
  const task = openTask({ ...options, job: 7 });
  const put = (name, content = name) => r.write(name, content, task.path);
  const file = name => join(task.path, name);
  put('Source/A.cpp', 'done');
  r.git('-C', task.path, 'commit', '-qam', 'deliver');
  const tip = r.git('rev-parse', task.name);
  r.git('merge', '--ff-only', tip);
  const v = { ...options, state: 'merged', tip, merged: tip, task };
  return { ...r, v, put, file, root: area(v.cwd, v.space) };
}

const shot = 'Saved/QA/截图/通过.png';
const obj = 'Intermediate/Build/Win64/Demo.cpp.obj';

test('known editor reports, shader outputs, tools and original samples survive, session secrets do not', () => {
  const classify = recyclePolicy({ engineProfile: 'unreal' }, ['Demo.uproject', 'Source/Demo/Demo.Build.cs']);
  const keep = ['Saved/CollisionSlice/events.jsonl', 'Saved/Temp/UE/UECrashContext-1500.xml',
    'Saved/QA/Display/demo.folder', 'Saved/QA/Display/review.cjs', 'Saved/QA/Display/model.verts.bin',
    'Saved/QA/Display/original.faces.bin', 'Saved/QA/Display/elevation.npz', 'Saved/QA/Display/material.dds',
    'Saved/QA/Display/tmp/extensions/.cache/compat.dat', 'Saved/QA/Display/proposed.patch',
    'Saved/QA/Display/file.dxil', 'Saved/QA/Display/file.asm', 'Saved/QA/Display/file.hlsl',
    'Saved/SourceControl/UncontrolledChangelists.json', 'Saved/UnrealBuildTool/BuildConfiguration.xml',
    'Saved/ShaderDebugInfo/PCD3D_SM6/Material/CompileDXC.bat', 'Saved/ShaderDebugInfo/PCD3D_SM6/DebugHash_' + 'a'.repeat(64),
    'Intermediate/PipInstall/Lib/site-packages/plugin_site_package.pth', 'Intermediate/PipInstall/extra_urls.txt',
    'Intermediate/ShaderAutogen/PCD3D_SM5/AutogenShaderHeaders.ush', 'Intermediate/TargetInfo.json',
    'Intermediate/Build/Win64/ProjectEditor.deps', 'Intermediate/Build/Win64/Development/Module.Demo.cpp.old',
    'Intermediate/Build/Win64/Demo.rc2.res', 'Intermediate/Build/Win64/Editor.dll.rsp.old'];
  const discard = ['Saved/MCP/capability-token', 'Saved/MCP/diagnostics/current-session.json.tmp',
    'Saved/Temp/UE/Engine-Build.bat.lock', 'Saved/UBA/.isNotAWS', 'Saved/UBA/cas/casdb',
    'Saved/D3DDriverByteCodeBlob_V4318_D11524_S1399068586_R161.ushaderprecache',
    'DerivedDataCache/VT/TEXTURE_' + 'a'.repeat(32) + '_VTCHUNK' + 'b'.repeat(40)];
  for (const path of keep) assert.equal(classify(path), 'archive', path);
  for (const path of discard) assert.equal(classify(path), 'cache', path);
  for (const path of ['Saved/MCP/backup.json', 'Saved/QA/.secrets/key.txt', 'Saved/private.ini', 'Saved/QA/original.bin',
    'Saved/Temp/UE/Private.bat', 'Saved/UBA/key', 'Intermediate/PipInstall/secret.pth', 'Intermediate/Build/artist.uasset'])
    assert.equal(classify(path), undefined, path);
  assert.equal(recyclePolicy({}, [])('Saved/MCP/capability-token'), undefined);
});

test('recycling preserves evidence, history and the active checkout, even on a later main', async t => {
  const { v, git, put, write, read, root } = setup(t);
  const active = openTask({ ...v, job: 8 });
  const retained = [shot, 'Saved/QA/script.py', 'Saved/QA/tree.fbx', 'Saved/QA/model.blend',
    'Saved/QA/DDC/test.webp', 'Saved/QA/run.lock', 'Saved/Logs/editor.log', 'Saved/Autosaves/Level.umap',
    'Binaries/Win64/UnrealEditor-Demo.dll', 'Binaries/Win64/UnrealEditor-Demo.pdb',
    'Plugins/Water/Binaries/Win64/UnrealEditor-Water.dll'];
  for (const name of retained) put(name);
  const cache = [obj, 'DerivedDataCache/1/a.udd', 'Saved/QA/DDC/Content/4/b.udd', 'Saved/MCP/capability-token',
    'Plugins/Water/Intermediate/Build/Win64/Water.cpp.obj'];
  for (const name of cache) put(name);
  write(shot, 'keep', active.path);
  write(shot, 'main');
  write('Source/B.cpp', 'later');
  git('commit', '-qam', 'advance');
  let approvals = 0;
  const result = await work('recycleTask', v, () => ++approvals > 0);
  assert.equal(result.state, 'done', result.reason);
  assert.ok(approvals >= 3);
  assert.equal(result.branch, v.task.name);
  assert.equal(result.archived, retained.length);
  assert.ok(result.bytes >= cache.reduce((n, name) => n + Buffer.byteLength(name), 0));
  assert.equal(result.archiveBytes, retained.reduce((n, name) => n + Buffer.byteLength(name), 0));
  assert.ok(result.archive.startsWith(join(root, 'archive', 'job-7')));
  const manifest = JSON.parse(read('manifest.json', result.archive));
  assert.equal(manifest.merged, v.merged);
  for (const name of retained) {
    assert.equal(read(name, result.archive), name);
    assert.equal(manifest.files.find(f => f.name === name).sha256, createHash('sha256').update(name).digest('hex'));
  }
  for (const name of cache) assert.equal(existsSync(join(result.archive, name)), false);
  assert.equal(existsSync(v.task.path), false);
  assert.equal(git('rev-parse', v.task.name), v.tip);
  assert.equal(git('show', v.tip + ':Source/A.cpp'), 'done');
  assert.equal(read(shot, active.path), 'keep');
  assert.equal(read(shot), 'main');
  assert.equal(read('Source/B.cpp'), 'later');
});

test('unrecognized files, changes, links and foreign paths block recycling before any write', async t => {
  const { v, root, put, file, read, git } = setup(t);
  put(shot);
  put(obj);
  async function blocked(candidate = v) {
    const result = await recycleTask(candidate, () => false);
    assert.equal(result.state, 'skipped');
    assert.ok(result.reason);
    assert.equal(existsSync(join(root, 'archive')), false);
    for (const name of [shot, obj]) assert.equal(read(name, v.task.path), name);
  }
  for (const name of ['Saved/QA/unfamiliar.xyz', 'Saved/private.key', 'Binaries/Win64/ThirdParty.dll',
    'Plugins/Pack/Intermediate/Build/Runtime.cpp.obj', 'Intermediate/Build/original.uasset', 'new.cpp']) {
    put(name);
    await blocked();
    unlinkSync(file(name));
  }
  await blocked({ ...v, state: 'empty' });
  await blocked({ ...v, merged: v.task.head });
  await blocked({ ...v, tip: v.task.head });
  await blocked({ ...v, task: { ...v.task, path: v.cwd } });
  await blocked({ ...v, engineProfile: 'unity' });
  git('worktree', 'lock', v.task.path);
  await blocked();
  git('worktree', 'unlock', v.task.path);
  linkSync(file(shot), file('Saved/QA/hard.png'));
  await blocked();
  unlinkSync(file('Saved/QA/hard.png'));
  symlinkSync(v.cwd, file('Saved/QA/link'), 'junction');
  await blocked();
});

test('canceling an archived delivery leaves its source intact and reuses the verified backup', async t => {
  const { v, root, put, read } = setup(t);
  put(shot);
  put(obj);
  assert.equal(await recycleTask(v, () => false), null);
  assert.equal(existsSync(join(root, 'archive')), false);
  let calls = 0;
  assert.equal(await recycleTask(v, () => ++calls === 1), null);
  const base = join(root, 'archive', 'job-7');
  const [archived] = readdirSync(base);
  assert.equal(read(shot, join(base, archived)), shot);
  for (const path of [shot, obj]) assert.equal(read(path, v.task.path), path);
  const result = await recycleTask(v, () => true);
  assert.equal(result.state, 'done', result.reason);
  assert.equal(result.archive, join(base, archived));
  assert.deepEqual(readdirSync(base), [archived]);
});

test('archive and source tampering after the first gate prevent any unlink', async t => {
  const { v, put, write, read, root } = setup(t);
  put(shot);
  put(obj);
  const base = join(root, 'archive', 'job-7');
  for (const edit of [() => put('Saved/QA/late.png'), () => put(shot, 'new'), () => {
    for (const dir of readdirSync(base)) write(shot, 'corrupt', join(base, dir));
  }]) {
    let calls = 0;
    const result = await recycleTask(v, () => {
      if (++calls === 2) edit();
      return true;
    });
    assert.equal(calls, 2);
    assert.equal(result.state, 'skipped', result.reason);
    assert.match(result.reason, /回收期间/);
    assert.equal(read(obj, v.task.path), obj);
    assert.equal(read('Source/A.cpp', v.task.path), 'done');
  }
});

test('archive junction and tracked modifications are rejected without removing the source', async t => {
  const { v, root, put, read } = setup(t);
  put(shot);
  symlinkSync(v.cwd, join(root, 'archive'), 'junction');
  const result = await recycleTask(v, () => true);
  assert.equal(result.state, 'skipped');
  assert.equal(existsSync(join(v.cwd, 'job-7')), false);
  assert.equal(read(shot, v.task.path), shot);
  put('Source/A.cpp', 'local edit');
  const blocked = await recycleTask(v, () => false);
  assert.equal(blocked.state, 'skipped');
  assert.equal(read('Source/A.cpp', v.task.path), 'local edit');
});
