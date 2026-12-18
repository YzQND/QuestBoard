import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Center } from '../dispatch/center.mjs';
import examples from '../examples/adapter.mjs';
import { Store } from '../src/store.mjs';
import { providers, register } from './index.mjs';

test('a ticket selects the offline example in a private registry and gets a real review event', async t => {
  const registry = new Map();
  register(registry, 'other', {
    name: 'Other', tools: true, sandbox: true,
    create() { assert.fail('Unexpected fallback to the project preference'); },
  });
  for (const { id, ...adapter } of examples) register(registry, id, adapter);
  assert.equal(providers.has('line-counter'), false);
  const cwd = mkdtempSync(join(tmpdir(), 'qb-adapter-'));
  const store = new Store(':memory:');
  const center = new Center(store, registry);
  t.after(async () => {
    await center.close();
    store.close();
    rmdirSync(cwd);
  });
  center.start();
  const { id: project } = store.createProject({ name: 'Demo' });
  const command = (action, data) => center.command('/api/center/' + action, { project, ...data });
  await command('settings', { cwd, engine: 'generic', provider: 'other', mode: 'manual', network: false, gitCommit: false });
  const ticket = store.create({
    project, provider: 'line-counter', title: 'Count description lines', description: 'First\n  \nSecond\nThird',
  });
  await command('dispatch', { kind: 'once', ticket: ticket.id, revision: ticket.revision, paths: [], editor: false });
  await command('start');
  const deadline = Date.now() + 5000;
  const job = () => center.snapshot(project).jobs.find(row => row.ticket === ticket.id);
  while (['queued', 'starting', 'running'].includes(job().status) && Date.now() < deadline) await delay(10);
  assert.equal(job().status, 'review', job().reason);
  assert.equal(job().provider, 'line-counter');
  const result = store.get(ticket.id);
  assert.equal(result.status, 'review');
  assert.equal(result.result, 'Non-empty lines: 3');
  assert.ok(result.verification.includes('#' + ticket.id));
  assert.equal(result.events.at(-1).action, 'submit');
  assert.deepEqual(readdirSync(cwd), []);
});

test('the demo declines other work and cannot use ticket tools after close', async () => {
  const task = { title: 'Implement a feature', description: 'Example only' };
  const tools = [{ name: 'questboard_read', async call() { return { text: JSON.stringify(task) }; } }];
  const driver = await examples[0].create({ cwd: '.', tools });
  const session = await driver.open({ cwd: '.', readOnly: true, permissions: { writableRoots: [], network: false } });
  const run = () => session.run('demo', () => {});
  assert.equal(JSON.parse((await run()).answer).status, 'blocked');
  await driver.close();
  await assert.rejects(run, /closed/);
});
