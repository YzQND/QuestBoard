import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { Center } from './center.mjs';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'qb-models-'));
  const path = join(cwd, 'board.sqlite');
  const store = new Store(path);
  t.after(() => {
    store.close();
    rmSync(cwd, { recursive: true });
  });
  const project = store.createProject({ name: 'A' }).id;
  const catalog = {
    defaultModel: 'vendor/one', defaultEffort: 'fast', secret: 'private',
    models: [
      { id: 'vendor/one', defaultEffort: 'long', efforts: [{ id: 'fast' }, { id: 'long' }] },
      { id: 'two:latest', defaultEffort: 'auto', efforts: [{ id: 'auto' }, { id: 'long' }] },
      { id: 'minimal', internal: 'private' },
    ],
  };
  const provider = { name: 'Other', catalog: async () => catalog };
  const center = new Center(store, new Map([['other', provider]]));
  const command = (action, args = {}) => center.command('/api/center/' + action, { project, ...args });
  const snapshot = () => center.snapshot(project);
  const save = options => command('settings', { cwd, provider: 'other', mode: 'hybrid', ...options });
  const dispatch = async options => {
    const { id, revision } = store.create({ project, title: 'T', description: 'test' });
    await command('dispatch', { ticket: id, revision, kind: 'once', paths: [], ue: false, ...options });
    const { model, effort } = snapshot().jobs[0];
    return [model, effort];
  };
  return { store, project, path, catalog, provider, command, snapshot, save, dispatch };
}

test('project and independent job choices resolve against the selected model and persist in the queue', async t => {
  const { path, project, snapshot, save, dispatch, catalog, store } = fixture(t);
  await save({ model: 'two:latest', effort: 'long' });
  const settings = snapshot().settings;
  assert.deepEqual(await dispatch({ kind: 'auto' }), ['two:latest', 'long']);
  assert.deepEqual(await dispatch({ effort: '' }), ['two:latest', 'auto']);
  assert.deepEqual(await dispatch({ model: 'vendor/one' }), ['vendor/one', 'long']);
  assert.deepEqual(await dispatch({ model: '', effort: '' }), ['vendor/one', 'fast']);
  assert.deepEqual(await dispatch({ model: 'minimal', effort: '' }), ['minimal', '']);
  assert.deepEqual(snapshot().settings, settings);
  const other = store.createProject({ name: 'B' }).id;
  const jobs = snapshot().jobs;
  catalog.defaultModel = 'minimal';
  const reopened = new Store(path);
  try {
    const center = new Center(reopened, new Map([['other', {}]]));
    assert.deepEqual(center.snapshot(project).jobs, jobs);
    assert.equal(center.snapshot(other).settings.effort, '');
  } finally { reopened.close(); }
});

test('no polling of platform, raw errors, stale settings, unknown ids or unsupported combinations', async t => {
  const { catalog, provider, command, snapshot, save, dispatch } = fixture(t);
  let calls = 0;
  provider.catalog = async () => { calls++; return catalog; };
  snapshot();
  assert.equal(calls, 0);
  assert.doesNotMatch(JSON.stringify(await command('catalog')), /private/);
  await assert.rejects(save({ model: 'missing' }), { status: 400 });
  await assert.rejects(save({ effort: 'auto' }), { status: 400 });
  await save({ effort: 'long' });
  await assert.rejects(dispatch({ effort: '', resolved: { model: 'vendor/one', effort: 'long' } }), { status: 409 });
  await assert.rejects(dispatch({ model: 'minimal' }), { status: 400 });
  await assert.rejects(dispatch({ effort: null }), { status: 400 });
  await assert.rejects(dispatch({ model: 'two:latest', effort: 'fast' }), { status: 400 });
  catalog.models[0].efforts.pop();
  await assert.rejects(dispatch(), { status: 400 });
  provider.catalog = async () => { throw new Error('private'); };
  await assert.rejects(dispatch(), { status: 503, message: /^(?!.*private)/ });
  const pending = Promise.withResolvers();
  provider.catalog = () => pending.promise;
  const stale = dispatch({ effort: 'fast' });
  provider.catalog = async () => catalog;
  await save({ effort: 'fast' });
  pending.resolve(catalog);
  await assert.rejects(stale, { status: 409 });
  assert.equal(snapshot().jobs.length, 0);
  assert.deepEqual(await dispatch({ resolved: { model: 'vendor/one', effort: 'fast' } }), ['vendor/one', 'fast']);
});

test('upgrading preserves earlier model, access and job records with no effort override', async t => {
  const { project, path, save, dispatch, snapshot } = fixture(t);
  await save({ model: 'vendor/one', network: false });
  await dispatch();
  const { settings, jobs } = snapshot();
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`DROP TABLE job_continuations; DROP INDEX job_deliveries;
      ALTER TABLE jobs DROP COLUMN effort; ALTER TABLE dispatch_settings DROP COLUMN effort;
      ALTER TABLE jobs DROP COLUMN standards; ALTER TABLE dispatch_settings DROP COLUMN standardsDir;`);
  } finally { legacy.close(); }
  const upgraded = new Store(path);
  try {
    const result = new Center(upgraded, new Map()).snapshot(project);
    assert.deepEqual(result.settings, settings);
    assert.deepEqual(result.jobs, [{ ...jobs[0], effort: '' }]);
  } finally { upgraded.close(); }
});

test('an older delivery can be selected beyond the history window and queued across restart', async t => {
  const { store, project, path, provider, save, dispatch, command, snapshot } = fixture(t);
  provider.resume = true;
  await save({ model: 'vendor/one' });
  await dispatch();
  const { ticket, id } = snapshot().jobs[0];
  store.control((q, tx) => {
    const first = q.job(id);
    tx.take(first);
    tx.finish(first, '完成', '已验证');
    q.update(first, 'review', '已交付', tx.now, 'original-thread');
  });
  store.action(ticket, 'reopen', { actor: '制作人', text: '需要补充' });
  // A cancelled authorization is not a delivery, even for this same ticket.
  for (let i = 0; i < 61; ++i) {
    await command('dispatch', { ticket, revision: store.get(ticket).revision, kind: 'once', paths: [], ue: false });
    const [queued] = store.control(q => q.current());
    await command('jobs/' + queued.id + '/cancel');
  }
  const { available, jobs } = snapshot();
  assert.ok(!jobs.some(job => job.id === id));
  assert.equal(available[0].resumeFrom, id);
  await command('dispatch', { ticket, revision: available[0].revision, kind: 'once', paths: [], ue: false,
    resumeFrom: id, model: 'two:latest', effort: 'long' });
  const restored = new Store(path);
  try {
    const state = new Center(restored, new Map([['other', provider]])).snapshot(project);
    const [next] = state.jobs;
    assert.equal(next.status, 'queued');
    assert.equal(next.resumeFrom, id);
    assert.deepEqual([next.model, next.effort], ['two:latest', 'long']);
    assert.doesNotMatch(JSON.stringify(state), /original-thread/);
  } finally { restored.close(); }
});
