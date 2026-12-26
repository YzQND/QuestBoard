import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { createServer } from '../src/http.mjs';
import { Center } from './center.mjs';

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'qb-controller-'));
  let now = Date.now();
  const store = new Store(':memory:', () => now);
  const project = store.createProject({ name: '本地验证' }).id;
  const center = new Center(store, new Map([['test', { name: 'Test' }]]));
  const settings = { cwd, mode: 'hybrid', provider: 'test', model: '', effort: '', network: false, gitCommit: false, channelRoots: '' };
  store.control(q => q.save(project, settings));
  t.after(async () => {
    await center.close();
    store.close();
    rmdirSync(cwd);
  });
  return { center, store, project, settings, advance: () => { now += 7200000; } };
}

test('unclean shutdown never expires a controller-owned lease or silently restarts work', async t => {
  const { center, store, project, settings, advance } = setup(t);
  const ticket = store.create({ project, title: '检查场景', description: '仅测试' });
  const version = store.version(project);
  store.control((q, tx) => {
    q.enqueue(ticket, { ...settings, ue: true, paths: [], kind: 'auto' }, tx.now);
    const [job] = q.current();
    tx.take(job);
    q.update(job, 'running', '', tx.now, 'test-session');
  });
  assert.ok(store.version(project) > version);
  advance();
  assert.equal(store.get(ticket.id).status, 'active');
  assert.equal(store.claimNext({ project, actor: 'unrelated' }), null);
  center.start();
  const state = center.snapshot(project);
  assert.equal(state.paused, true);
  assert.equal(state.ueActive, 1);
  assert.equal(state.jobs[0].status, 'held');
  assert.equal(state.jobs[0].canResume, false);
  assert.equal(store.get(ticket.id).dispatchStatus, 'held');
  assert.throws(() => new Center(store).start(), /已有调度服务/);
  const other = store.createProject({ name: '其他工程' }).id;
  await assert.rejects(center.command('/api/center/jobs/1/handoff', { project: other }), { status: 403 });
  await center.command('/api/center/jobs/1/handoff', { project });
  assert.equal(store.get(ticket.id).status, 'open');
});

test('restart keeps closed phases queued in request order and interrupts genuinely active ones', async t => {
  const { center, store, project, settings } = setup(t);
  for (const name of ['A', 'B', 'C']) {
    const ticket = store.create({ project, title: name, description: '仅测试' });
    store.control((q, tx) => {
      q.enqueue(ticket, { ...settings, ue: false, paths: [], dynamic: true, kind: 'auto' }, tx.now);
      const job = q.current().find(j => j.ticket === ticket.id);
      tx.take(job);
      q.update(job, 'running', '', tx.now, 'session-' + name);
    });
  }
  const waiting = () => store.control(q => q.current().filter(j => j.request).sort((a, b) => a.sequence - b.sequence));
  store.control((q, tx) => {
    for (const id of [2, 1]) {
      q.release(q.job(id), tx.now, { paths: ['Source'], ue: true, exclusive: false, reason: '编译' });
    }
  });
  const before = waiting();
  assert.deepEqual(before.map(j => j.id), [2, 1]);
  center.start();
  assert.equal(center.snapshot(project).paused, true);
  assert.deepEqual(waiting(), before);
  assert.equal(store.control(q => q.job(3).status), 'held');
  assert.equal(center.snapshot(project).active, 0);
  assert.equal(center.snapshot(project).ueActive, 0);
});

test('local control rejects cross-origin requests and stale authorization', async t => {
  const { center, store, project, settings } = setup(t);
  center.start();
  const server = createServer(store, center).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const control = url + '/api/center';
  const headers = { 'X-QuestBoard-Control': '1', 'Content-Type': 'application/json', Origin: url };
  const post = (path, body, extra) => fetch(control + path, {
    method: 'POST', body: JSON.stringify({ project, ...body }), headers: { ...headers, ...extra },
  });
  assert.equal((await fetch(control + '?project=1')).status, 403);
  for (const header of [{ Origin: 'null' }, { Origin: 'https://example.org' }, { 'X-QuestBoard-Control': '0' }]) {
    assert.equal((await post('/start', {}, header)).status, 403);
    assert.equal((await post('/catalog', {}, header)).status, 403);
  }
  assert.deepEqual(await (await post('/catalog')).json(), { models: [], defaultModel: '', defaultEffort: '' });
  assert.equal(center.paused, true);
  const ticket = store.create({ project, title: '清单', description: '仅测试' });
  const body = { ticket: ticket.id, revision: ticket.revision, kind: 'once', paths: [], ue: false };
  const stale = { ...settings, model: 'changed' };
  assert.equal((await post('/dispatch', { ...body, settings: stale })).status, 409);
  assert.equal((await post('/settings', { ...settings, provider: 'unknown' })).status, 400);
  assert.equal((await post('/dispatch', { ...body, model: 'not-offered' })).status, 400);
  assert.equal((await post('/dispatch', { ...body, effort: 'unexpected' })).status, 400);
  assert.equal((await post('/dispatch', { ...body, settings })).status, 200);
  const result = await (await fetch(control + '?project=1', { headers })).json();
  assert.equal(result.jobs[0].status, 'queued');
  assert.ok(!('session' in result.jobs[0]));
  assert.equal((await post('/settings', settings)).status, 409);
  const { controlRevision } = result.jobs[0];
  assert.equal((await post('/jobs/1/cancel')).status, 400);
  assert.equal((await post('/jobs/1/cancel', { controlRevision: controlRevision - 1 })).status, 409);
  assert.equal((await post('/jobs/1/cancel', { controlRevision })).status, 200);
  assert.ok(store.action(ticket.id, 'claim', { actor: 'manual' }).token);
});

test('explicit single dispatch precedes equally available automatic work', async t => {
  const { center, store, project } = setup(t);
  center.start();
  for (const [kind, priority] of [['auto', 'P0'], ['once', 'P2'], ['auto', 'P1']]) {
    const { id, revision } = store.create({ project, title: kind, description: 'test', priority });
    await center.command('/api/center/dispatch', { project, ticket: id, revision, kind, paths: [], ue: false });
  }
  assert.deepEqual(store.control(q => q.current().map(j => j.ticket)), [2, 1, 3]);
});
