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
import { asset, chatConflict, conflict } from './resources.mjs';
import { assetBlockers } from './versions.mjs';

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

test('retained files and chats see external editor writes even for isolated jobs', () => {
  const locked = { ticket: 1, project: 1, cwd: 'Games', path: 'Tools/Cache/data.bin' };
  const job = { ticket: 2, project: 2, cwd: 'Elsewhere', paths: ['Source'], ue: true,
    channelRoots: 'Temp\nGames/Tools' };
  for (const isolated of [false, true]) {
    const editor = { ...job, isolated };
    assert.deepEqual(assetBlockers(editor, [locked]), [locked]);
    assert.equal(chatConflict(editor, ['Games/Tools/Cache']), true);
    assert.equal(chatConflict(editor, ['Elsewhere']), !isolated);
    assert.equal(chatConflict(editor, ['Elsewhere/Other']), false);
    assert.equal(chatConflict({ ...editor, ue: false }, ['Games']), false);
    assert.deepEqual(assetBlockers({ ...editor, ue: false }, [locked]), []);
    assert.equal(chatConflict({ ...editor, dynamic: true, paths: [] }, ['Games']), false);
  }
});

test('manual claims and chat admission check the same extra editor directories in both orders', t => {
  const { store } = fixture(t);
  const settings = { cwd: folder(t), mode: 'manual', provider: 'test', model: '', channelRoots: folder(t) };
  const project = store.createProject({ name: 'Editor' }).id;
  const other = store.createProject({ name: 'Tools' }).id;
  store.control(q => {
    q.save(project, settings);
    const id = q.holdWrite(other, 'chat', 1, settings.channelRoots);
    assert.match(q.manualConflict(project), /对话/);
    q.finishWrite(id);
    assert.equal(q.manualConflict(project), '');
  });
  const ticket = store.create({ project, title: 'Editor', description: 'Test' });
  store.action(ticket.id, 'claim', { actor: 'Tester' });
  assert.equal(store.control(q => q.canWriteChat(other, settings.channelRoots)), false);
});

// Stop at the Git worker boundary to inspect which side acquired the lane.
function validation(t) {
  const { store, center } = fixture(t);
  const game = store.createProject({ name: 'Game' }).id;
  const tools = store.createProject({ name: 'Tools' }).id;
  const settings = { mode: 'hybrid', provider: 'test', model: '', engine: 'unreal' };
  const cwd = folder(t), dir = folder(t);
  const channelRoots = join(dir, 'Output');
  mkdirSync(channelRoots);
  store.control(q => {
    q.save(game, { ...settings, cwd, channelRoots, isolated: true });
    q.save(tools, { ...settings, cwd: dir });
  });
  const job = (project, title, paths, dynamic = false) => {
    const row = store.create({ project, title, description: title });
    return store.control((q, tx) => {
      q.enqueue(row, { ...q.settings(project), paths, dynamic, ue: false, kind: 'once' }, tx.now);
      return q.current().find(j => j.ticket === row.id);
    });
  };
  const start = j => store.control((q, tx) => {
    tx.take(j);
    q.update(j, 'starting', '', tx.now);
    q.update(q.job(j.id), 'running', '', tx.now, 'session-' + j.id);
    return q.job(j.id);
  });
  const review = j => store.control((q, tx) => {
    tx.finish(j, 'Ready', 'Tested');
    q.update(j, 'review', '', tx.now);
  });
  const delivery = start(job(game, 'Delivery', ['Game.cpp']));
  review(delivery);
  const v = store.control((q, tx) => q.versions.edit(q.versions.get(delivery.id), 'ready',
    { plan: { candidate: 'candidate' } }, tx.now));
  center.workshop.load = async row => row.state;
  const load = () => center.workshop.perform('load', { project: game, cwd, job: v.job, updated: v.updated,
    revision: store.get(v.ticket).revision, candidate: v.plan.candidate });
  const request = () => {
    const reader = start(job(tools, 'Reader', [], true));
    store.control((q, tx) => q.release(reader, tx.now, { ue: true, paths: ['Common.cpp'], reason: 'Editor' }));
    return reader;
  };
  const snapshot = j => center.snapshot(tools).jobs.find(row => row.id === j.id);
  return { store, center, tools, job, start, review, delivery, load, request, snapshot };
}

test('verification and a non-editor writer exclude each other in an extra directory in either order', async t => {
  const { job, start, tools, review, load, snapshot, delivery } = validation(t);
  const writer = start(job(tools, 'Writer', ['Output/A.cpp']));
  await assert.rejects(load(), /通道/);
  review(writer);
  assert.equal(await load(), 'loading');
  assert.deepEqual(snapshot(job(tools, 'Next', ['Output/B.cpp'])).waitingFor, [delivery.ticket]);
  assert.deepEqual(snapshot(job(tools, 'Elsewhere', ['Source/B.cpp'])).waitingFor, []);
});

test('only a runnable editor request goes ahead of manual verification', async t => {
  const { center, request, load, snapshot, delivery } = validation(t);
  const reader = request();
  center.paused = false;
  await assert.rejects(load(), /通道/);
  center.pause('Manual');
  assert.equal(await load(), 'loading');
  assert.deepEqual(snapshot(reader).waitingFor, [delivery.ticket]);
});

test('a waiter on another project’s unfinished shared file cannot stall verification', async t => {
  const { center, store, job, start, tools, request, snapshot, load } = validation(t);
  const owner = start(job(tools, 'Owner', ['Common.cpp'], true));
  store.control((q, tx) => {
    q.saveGit(owner.id, { pending: [['Common.cpp', 'stamp']] });
    q.release(owner, tx.now);
    q.update(q.job(owner.id), 'held', 'Paused', tx.now);
  });
  center.paused = false;
  assert.deepEqual(snapshot(request()).waitingFor, [owner.ticket]);
  assert.equal(await load(), 'loading');
});

test('upgrade preserves an uncertain build across restart without blocking unrelated engines', async t => {
  const file = join(folder(t), 'upgrade.sqlite');
  const original = new Store(file);
  const project = original.createProject({ name: 'Game' }).id;
  const ticket = original.create({ project, title: 'Build', description: 'Compile' });
  const opts = { cwd: folder(t), mode: 'hybrid', provider: 'test', model: '', isolated: true, engine: 'UE' };
  try {
    original.control((q, tx) => {
      q.save(project, opts);
      q.enqueue(ticket, { ...opts, paths: ['Source'], ue: true, kind: 'once' }, tx.now);
      const [job] = q.current();
      q.update(job, 'review', '', tx.now);
      q.versions.edit(q.versions.get(job.id), 'merged', { buildPending: true, mainBuild: { uncertain: true } }, tx.now);
      q.db.exec('DROP TABLE external_writes; ALTER TABLE jobs DROP COLUMN controlRevision');
    });
  } finally { original.close(); }

  const store = new Store(file);
  const center = new Center(store);
  const other = folder(t);
  try {
    center.start();
    const [hold] = center.snapshot(project).uncertainWrites;
    assert.equal(hold.kind, 'build');
    assert.equal(store.control(q => q.writeBusy({ cwd: other, engineProfile: 'unreal' }, true)), true);
    assert.equal(store.control(q => q.writeBusy({ cwd: other, engineProfile: 'unity' }, true)), false);
    assert.equal(store.control(q => q.canWriteChat(project, opts.cwd)), false);
    await center.command('/api/center/release-write', { project, id: hold.id, confirmed: true });
    assert.equal(store.control(q => q.buildBusy()), false);
    assert.ok(store.control(q => q.versions.failedBuild(ticket.id)));
  } finally { await center.close(); store.close(); }
  const again = new Store(file);
  try { assert.deepEqual(again.control(q => q.uncertainWrites(project)), []); }
  finally { again.close(); }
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
