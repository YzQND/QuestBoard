import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { capabilities, loadExternal, providers, register } from '../runners/index.mjs';
import { Center } from './center.mjs';

function folder(t) {
  const path = mkdtempSync(join(tmpdir(), 'qb-platforms-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function until(check) {
  const end = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < end, 'Timed out waiting for ' + check);
    await delay(10);
  }
}

test('only reviewed managed adapter definitions or data-only MCP queue names enter the registry', t => {
  const registry = new Map();
  const adapter = { name: 'Test', tools: true, sandbox: true, create() {}, secret: 'private' };
  for (const id of ['mcp', 'mcp.other', 'invalid id', '../x', '__proto__']) assert.throws(() => register(registry, id, adapter));
  for (const bad of [{ phases: true }, { resume: 1 }, { tools: false }, { sandbox: false }, { create: null }, { limit: 0 }]) {
    assert.throws(() => register(registry, 'unit', { ...adapter, ...bad }));
  }
  register(registry, 'unit', adapter);
  assert.throws(() => register(registry, 'unit', adapter));
  const publicInfo = capabilities('unit', registry.get('unit'));
  assert.equal(publicInfo.phases, false);
  assert.equal(publicInfo.resume, false);
  assert.equal(publicInfo.secret, undefined);
  const codex = capabilities('codex', providers.get('codex'));
  for (const feature of ['tools', 'sandbox', 'catalog', 'phases', 'images', 'resume', 'steer', 'interrupt', 'link', 'extraRoots'])
    assert.equal(codex[feature], true);
  const file = join(folder(t), 'agents.json');
  assert.equal(loadExternal(file).size, 0);
  for (const bad of [{ mcp: [] }, { mcp: { art: { command: 'no' } } }, { mcp: { '../x': 'test' } }, { mcp: {}, command: 'bad' }]) {
    writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => loadExternal(file));
  }
  writeFileSync(file, JSON.stringify({ mcp: { art: 'Art Agent', qa: 'QA' } }));
  assert.deepEqual([...loadExternal(file)], [['mcp.art', 'Art Agent'], ['mcp.qa', 'QA']]);
});

test('legacy boards acquire an empty platform, edits persist and an untargeted queue cannot silently take assigned work', t => {
  const file = join(folder(t), 'board.sqlite');
  const initial = new Store(file);
  const { id: project } = initial.createProject({ name: 'Example' });
  const row = initial.create({ project, title: 'Task', description: 'Example' });
  initial.close();
  const db = new DatabaseSync(file);
  db.exec('ALTER TABLE tickets DROP COLUMN provider; DROP TABLE project_engines; ALTER TABLE jobs DROP COLUMN engine; ALTER TABLE jobs DROP COLUMN engineProfile');
  db.close();
  const store = new Store(file);
  assert.equal(store.get(row.id).provider, '');
  assert.equal(store.get(row.id).engineProfile, 'auto');
  const actor = 'Reviewer';
  const edit = { actor, revision: row.revision };
  assert.throws(() => store.action(row.id, 'edit', { ...edit, provider: 'name/command' }), { status: 400 });
  const updated = store.action(row.id, 'edit', { ...edit, provider: 'codex' });
  assert.throws(() => store.action(row.id, 'edit', { ...edit, provider: 'mcp' }), { status: 409 });
  assert.equal(store.claimNext({ project, actor }), null);
  const claim = { project, actor, provider: 'mcp', revision: updated.revision };
  assert.throws(() => store.action(row.id, 'claim', claim), { status: 409 });
  assert.throws(() => store.action(row.id, 'claim', { ...claim, project: 2 }), { status: 403 });
  store.close();
  const reopened = new Store(file);
  try {
    assert.equal(reopened.list({ project })[0].provider, 'codex');
    assert.ok(reopened.action(row.id, 'claim', { actor }).token);
  } finally { reopened.close(); }
});

async function fixture(t, { login, limit } = {}) {
  const store = new Store(':memory:');
  const cwd = folder(t);
  const registry = new Map(), calls = [], turns = [];
  const { id: project } = store.createProject({ name: 'Demo' });
  for (const name of ['alpha', 'beta']) {
    const model = name + '-model';
    register(registry, name, {
      name, tools: true, sandbox: true, resume: true, phases: name === 'alpha', images: name === 'alpha',
      limit: name === 'alpha' ? limit : undefined,
      async catalog() { return { defaultModel: model, models: [{ id: model }] }; },
      async create(options) {
        calls.push(name);
        await login?.(name);
        const tools = new Map(options.tools.map(tool => [tool.name, tool.call]));
        const open = ({ id, permissions, readOnly }) => ({
          id: id || name + '-private-' + calls.length,
          async run() {
            const { resolve, promise } = Promise.withResolvers();
            const info = JSON.parse((await tools.get('questboard_read')({})).text);
            turns.push({ name, id, info, permissions, readOnly, model: options.model, tools, finish: () => resolve({
              status: 'completed', answer: JSON.stringify({ status: 'review', result: 'Done', verification: 'Verified' }),
            }) });
            return promise;
          },
        });
        return { open, resume: open, async close() {} };
      },
    });
  }
  const center = new Center(store, registry);
  center.start();
  t.after(async () => { await center.close(); store.close(); });
  const command = (action, options) => center.command('/api/center/' + action, { project, ...options });
  await command('settings', { cwd, engine: 'Unity 6', mode: 'hybrid', network: false, gitCommit: false,
    provider: 'beta', model: 'beta-model' });
  const make = (title, provider) => store.create({ project, title, provider, description: 'Demo' });
  const enqueue = (row, changes = {}) => command('dispatch', { ticket: row.id, revision: row.revision,
    kind: 'once', paths: [row.title], editor: false, ...changes });
  const state = () => center.snapshot(project);
  const job = row => state().jobs.find(j => j.ticket === row.id);
  return { store, project, command, calls, make, enqueue, state, job, turns };
}

test('a single board mixes two managed agents without sharing model defaults, sessions or capabilities', async t => {
  const { command, store, state, make, enqueue, job, turns } = await fixture(t);
  const first = make('Code'), second = make('Art', 'beta'), third = make('Other', 'mcp');
  assert.equal(state().available.length, 2);
  await assert.rejects(enqueue(third, { provider: 'alpha' }), { status: 400 });
  await assert.rejects(enqueue(first, { provider: 'unknown' }), { status: 400 });
  await assert.rejects(enqueue(first, { model: 'beta-model' }), { status: 400 });
  await assert.rejects(enqueue(second, { dynamic: true, paths: undefined, editor: undefined }), { status: 400 });
  await enqueue(first);
  await enqueue(second);
  await command('start');
  await until(() => turns.length === 2);
  assert.deepEqual(turns.map(r => [r.name, r.model, r.tools.has('questboard_image')]),
    [['alpha', 'alpha-model', true], ['beta', 'beta-model', false]]);
  for (const r of turns) {
    assert.equal(r.info.project.engine, 'Unity 6');
    assert.equal(r.permissions.network, false);
  }
  assert.equal(state().active, 2);
  const source = job(second).id;
  for (const r of turns) r.finish();
  await until(() => state().active === 0);
  const reopen = row => store.action(row.id, 'reopen', { actor: 'QA', text: 'Revise' });
  const reopened = reopen(second);
  const revision = store.action(second.id, 'edit', { actor: 'Producer', revision: reopened.revision, provider: 'alpha' });
  const offer = state().available.find(r => r.id === second.id);
  assert.deepEqual([offer.resumeProvider, offer.resumeFrom], ['beta', source]);
  await assert.rejects(enqueue(revision, { provider: 'alpha', resumeFrom: source }), { status: 409 });
  await enqueue(revision, { provider: 'alpha' });
  await until(() => turns.length === 3);
  assert.equal(turns[2].id, undefined);
  assert.equal(store.get(second.id).provider, 'alpha');
  assert.equal(state().settings.provider, 'beta');
  assert.equal(turns[2].info.reopenReason, 'Revise');
  turns[2].finish();
  await until(() => job(second).status === 'review');
  const next = reopen(second);
  await enqueue(next, { resumeFrom: job(next).id });
  await until(() => turns.length === 4);
  assert.match(turns[3].id, /^alpha-private-/);
  assert.doesNotMatch(JSON.stringify(state()), /private-/);
  turns[3].finish();
  await until(() => job(next).status === 'review');
});

test('a slow or rate-limited platform cannot stop a different platform, silently reroute or retry work', async t => {
  const gate = Promise.withResolvers();
  let blocked = true;
  const { command, make, enqueue, calls, turns, job, state } = await fixture(t, {
    async login(name) {
      if (name !== 'alpha' || !blocked) return;
      await gate.promise;
      throw Object.assign(new Error('Quota reached'), { pause: true, safe: true });
    },
  });
  const a = make('First', 'alpha'), b = make('Second', 'alpha'), c = make('Third', 'beta');
  for (const r of [a, b, c]) await enqueue(r);
  await command('start');
  try {
    await until(() => turns.length === 1);
    assert.equal(turns[0].name, 'beta');
  } finally { gate.resolve(); }
  await until(() => job(a).status === 'failed');
  assert.equal(state().paused, false);
  assert.equal(job(b).reason, 'Quota reached');
  assert.equal(state().providers.find(p => p.id === 'alpha').paused, 'Quota reached');
  turns[0].finish();
  await until(() => job(c).status === 'review');
  assert.equal(job(b).status, 'queued');
  assert.deepEqual(calls, ['alpha', 'beta']);
  blocked = false;
  await command('pause');
  await command('start');
  await until(() => turns.length === 2);
  assert.equal(job(a).status, 'failed');
  assert.equal(turns[1].info.ticket, b.id);
  turns[1].finish();
  await until(() => job(b).status === 'review');
});

test('per-provider concurrency and cross-provider write conflicts are both honored', async t => {
  const { command, make, enqueue, turns, job } = await fixture(t, { limit: 1 });
  const a = make('Scenes', 'alpha'), b = make('Scripts', 'alpha'), c = make('Scenes/map', 'beta');
  for (const r of [a, b, c]) await enqueue(r);
  await command('start');
  await until(() => turns.length === 1);
  assert.match(job(b).reason, /名额/);
  assert.match(job(c).reason, /重叠/);
  turns[0].finish();
  await until(() => turns.length === 3);
  for (const r of turns.slice(1)) r.finish();
  await until(() => [a, b, c].every(r => job(r).status === 'review'));
});
