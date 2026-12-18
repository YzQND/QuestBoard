import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { validateRequest } from './brief.mjs';
import { cleanTaskCache } from './cache.mjs';
import { Center } from './center.mjs';
import { engineName, engineProfile, sameChannel } from './engines.mjs';
import { asset, conflict } from './resources.mjs';

function folder(t) {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), 'qb-engine-'));
  t.after(() => rmSync(cwd, { recursive: true }));
  return cwd;
}

function fixture(t) {
  const store = new Store(':memory:');
  const center = new Center(store, new Map([['test', { name: 'Local' }]]));
  t.after(async () => {
    await center.close();
    store.close();
  });
  const setup = options => center.command('/api/center/project-setup', { mode: 'existing', ...options });
  return { store, center, setup };
}

test('project metadata is bounded and opaque, common engine versions have a known profile', () => {
  for (const invalid of [null, '', ' ', {}, ['Unity'], 'Unity\nUE', 'ab\u202Ecd', 'a'.repeat(81)]) {
    assert.throws(() => engineName(invalid), { status: 400 });
  }
  assert.equal(engineName('  Metal 3  '), 'Metal 3');
  for (const ue of ['Unreal Engine 5.6', 'UE5', 'UE 5', 'unreal', '虚幻引擎5']) {
    assert.equal(engineProfile(ue), 'unreal');
  }
  assert.equal(engineProfile('Unity 6'), 'unity');
  assert.equal(engineProfile('Godot4.3'), 'godot');
  assert.equal(engineProfile('My engine 2'), 'generic');
  assert.equal(engineProfile(), 'auto');
});

test('auto detection inspects only root markers, ambiguities retain the global UE lock', t => {
  const cwd = folder(t);
  mkdirSync(join(cwd, 'Assets'));
  writeFileSync(join(cwd, 'Assets', 'Example.uproject'), '');
  assert.equal(engineProfile('auto', cwd), 'auto');
  mkdirSync(join(cwd, 'ProjectSettings'));
  assert.equal(engineProfile('auto', cwd), 'unity');
  writeFileSync(join(cwd, 'project.godot'), '');
  assert.equal(engineProfile('auto', cwd), 'auto');
  writeFileSync(join(cwd, 'Demo.uproject'), '');
  assert.equal(engineProfile('auto', cwd), 'unreal');
  assert.equal(engineProfile('generic', cwd), 'generic');
});

test('editor and asset conflicts respect the game, global UE lock, and overlapping external cache roots', () => {
  const ue = { project: 1, cwd: 'Terrain', engineProfile: 'unreal', ue: true, paths: ['Content'] };
  const other = { ...ue, project: 2, cwd: 'Tracker', engineProfile: 'unity' };
  assert.equal(conflict(ue, other), '');
  assert.match(conflict(ue, { ...other, engineProfile: 'auto' }), /UE/);
  assert.match(conflict(other, { ...other, paths: ['Scripts'] }), /编辑器/);
  assert.equal(sameChannel(ue, { ...other, cwd: 'Terrain/Tools' }), true);
  assert.equal(sameChannel({ ...ue, channelRoots: 'Cache' }, { ...other, channelRoots: 'Cache/Tools' }), true);
  assert.ok(conflict({ ...ue, channelRoots: 'Tracker/Content' }, { ...other, ue: false }));
  assert.equal(conflict({ ...ue, channelRoots: 'Cache' }, { ...other, channelRoots: 'Other' }), '');
  for (const path of ['Level.UNITY', 'Hero.prefab', 'Logo.asset', 'Map.scn', 'Sprite.res', 'Hero.uasset']) {
    assert.ok(asset(path));
    const task = { ...other, isolated: true, paths: [path], ue: false };
    assert.match(conflict(task, task), /资产/);
  }
  for (const path of ['Map.tscn', 'Player.gd', 'Player.cs', 'Player.cpp']) assert.equal(asset(path), false);
});

test('editor requests preserve legacy grants, protect binary packages, and reject contradictory fields', t => {
  const job = { cwd: folder(t), isolated: true, phase: 0, dynamic: true, ue: false, paths: [], exclusive: false };
  const request = { exclusive: false, reason: 'Edit assets', editor: false };
  for (const [profile, path] of [['unity', 'Scene.unity'], ['godot', 'World.scn'], ['auto', 'Map.umap']]) {
    const next = validateRequest({ ...job, engineProfile: profile }, { ...request, paths: [path] });
    assert.equal(next.ue, true);
  }
  const scene = { ...request, paths: ['Map.tscn'] };
  assert.equal(validateRequest({ ...job, engineProfile: 'godot' }, scene).ue, false);
  assert.equal(validateRequest(job, { ...scene, editor: true }).ue, true);
  assert.equal(validateRequest(job, { ...scene, editor: undefined, ue: true }).ue, true);
  assert.throws(() => validateRequest(job, { ...scene, ue: true }), { status: 400 });
});

test('setup preserves engine choice without a folder and auto detection persists with queued grants', async t => {
  const { store, center, setup } = fixture(t);
  const empty = await setup({ mode: 'new', name: 'Test', engine: 'Custom 8', genre: 'Racing' });
  const settings = center.snapshot(empty.id).settings;
  assert.equal(settings.engine, 'Custom 8');
  assert.equal(settings.engineProfile, 'generic');
  const cwd = folder(t);
  writeFileSync(join(cwd, 'project.godot'), '');
  const { id: project } = await setup({ cwd });
  assert.equal(center.snapshot(project).settings.engineProfile, 'godot');
  const ticket = store.create({ project, title: 'Map', description: 'Create map' });
  await center.command('/api/center/dispatch', { project, ticket: ticket.id, revision: ticket.revision,
    kind: 'once', paths: ['World.scn'], ue: false });
  const [job] = center.snapshot(project).jobs;
  assert.equal(job.engineProfile, 'godot');
  assert.equal(job.ue, true);
  assert.ok(!('channelRoots' in job));
  assert.throws(() => store.control(q => q.save(project, { ...q.settings(project), engine: 'Unity' })), { status: 409 });
});

test('manual claims and verification in different engines can coexist, UE retains its global lock', async t => {
  const { store, center, setup } = fixture(t);
  const add = async engine => {
    const { id: project } = await setup({ cwd: folder(t), engine });
    return store.create({ project, title: 'Test', description: 'Test' });
  };
  const ue = await add('UE5');
  const legacy = await add('auto');
  const unity = await add('Unity');
  const godot = await add('Godot');
  const claim = row => store.action(row.id, 'claim', { actor: 'Tester' });
  const token = claim(ue).token;
  assert.equal(center.snapshot(unity.project).ueActive, 0);
  assert.equal(center.snapshot(legacy.project).ueActive, 1);
  assert.throws(() => claim(legacy), { status: 409 });
  assert.ok(claim(unity).token);
  assert.equal(center.snapshot(godot.project).ueActive, 0);
  store.action(ue.id, 'release', { actor: 'Tester', token, text: 'Use isolated verification' });
  store.control((q, tx) => {
    const config = { ...q.settings(ue.project), isolated: true };
    q.save(ue.project, config);
    q.enqueue(tx.detail(ue.id), { ...config, paths: [], kind: 'once', ue: false }, tx.now);
    const [job] = q.current();
    const v = q.versions.get(job.id);
    q.versions.edit(v, 'testing', {}, tx.now);
  });
  assert.throws(() => claim(legacy), { status: 409 });
  assert.ok(claim(godot).token);
});

test('non-UE profiles are excluded before even opening a Git checkout', async () => {
  const result = await cleanTaskCache({ engineProfile: 'unity' }, () => assert.fail('unexpected cleanup'));
  assert.deepEqual(result, { state: 'done', files: 0, bytes: 0 });
});

test('legacy queued work keeps its UE channel across an additive schema upgrade', t => {
  const root = folder(t);
  const cwd = join(root, 'Game');
  mkdirSync(cwd);
  const db = join(root, 'legacy.sqlite');
  const old = new Store(db);
  try {
    const project = old.createProject({ name: 'Legacy' }).id;
    const ticket = old.create({ project, title: 'Original task', description: 'Test' });
    const settings = { cwd, mode: 'manual', provider: 'test', model: '' };
    old.control((q, tx) => {
      q.save(project, settings);
      q.enqueue(ticket, { ...settings, paths: ['Source'], ue: true, kind: 'once' }, tx.now);
      q.db.exec('DROP TABLE project_engines; ALTER TABLE jobs DROP COLUMN engine; ALTER TABLE jobs DROP COLUMN engineProfile');
    });
  } finally { old.close(); }
  const upgraded = new Store(db);
  try {
    upgraded.control(q => {
      const [job] = q.current();
      assert.equal(job.engineProfile, 'auto');
      assert.equal(q.settings(job.project).engine, 'auto');
      assert.equal(job.ue, true);
      assert.ok(conflict(job, { project: 2, engineProfile: 'unreal', ue: true }));
    });
  } finally { upgraded.close(); }
});

test('legacy UE settings can be saved with a returned delivery without changing its workspace', t => {
  const cwd = folder(t);
  const db = join(folder(t), 'legacy.sqlite');
  writeFileSync(join(cwd, 'Demo.uproject'), '');
  const legacy = new Store(db);
  const project = legacy.createProject({ name: 'Game' }).id;
  const ticket = legacy.create({ project, title: 'Map', description: 'Test' });
  const settings = { cwd, mode: 'hybrid', provider: 'codex', model: '', isolated: true, gitCommit: true };
  try {
    legacy.control((q, tx) => {
      q.save(project, settings);
      q.enqueue(ticket, { ...settings, paths: ['Content'], ue: true, kind: 'once' }, tx.now);
      const [job] = q.current();
      q.update(job, 'review', '', tx.now, 'original-session');
      q.versions.edit(q.versions.get(job.id), 'returned', {}, tx.now);
      q.db.exec(`DROP TABLE project_engines; DROP TABLE project_setup;
        ALTER TABLE jobs DROP COLUMN engine; ALTER TABLE jobs DROP COLUMN engineProfile;
        ALTER TABLE tickets DROP COLUMN provider;`);
    });
  } finally { legacy.close(); }

  const upgraded = new Store(db);
  try {
    const before = upgraded.control(q => q.versions.latest(ticket.id));
    assert.equal(upgraded.get(ticket.id).provider, '');
    const save = changes => upgraded.control(q => q.save(project, { ...q.settings(project), ...changes }));
    for (const change of [{ cwd: folder(t) }, { isolated: false }, { engine: 'Unity' }]) {
      assert.throws(() => save(change), /待处理交付/);
    }
    save({ model: 'other' });
    upgraded.control(q => {
      assert.equal(q.settings(project).model, 'other');
      assert.equal(q.settings(project).engineProfile, 'unreal');
      assert.equal(q.versions.mode(project), before.space);
      assert.deepEqual(q.versions.latest(ticket.id), before);
      assert.equal(q.job(before.job).session, 'original-session');
      assert.equal(q.job(before.job).ue, true);
    });
    assert.throws(() => save({ engine: 'Godot' }), /待处理交付/);
  } finally { upgraded.close(); }
});

test('detecting UE during a manual claim keeps the channel and cache protections', t => {
  const { store, center } = fixture(t);
  const cwd = folder(t);
  const project = store.createProject({ name: 'Manual' }).id;
  const save = changes => store.control(q => q.save(project, { cwd, mode: 'manual', provider: 'codex',
    model: '', ...changes }));
  save({});
  const ticket = store.create({ project, title: 'Manual task', description: 'Test' });
  store.action(ticket.id, 'claim', { actor: 'Tester' });
  writeFileSync(join(cwd, 'Game.uproject'), '');
  save({ effort: 'high' });
  assert.equal(center.snapshot(project).ueActive, 1);
  assert.throws(() => save({ engine: 'Unity' }), /手动接单/);
  assert.throws(() => save({ channelRoots: folder(t) }), /手动接单/);
});
