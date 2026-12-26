import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { Center } from './center.mjs';

const request = (paths = [], ue = false, exclusive = false) =>
  ({ status: 'resources', paths, ue, exclusive, reason: '下一阶段验证' });
const review = { status: 'review', result: '调整完毕', verification: '通过取景测试' };

async function waitFor(condition) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('等待状态超时 ' + condition);
    await delay(5);
  }
}

// Keep each phase open until the test sends a response. A new connection is
// expected for every resume, with the same session id and fresh permissions.
async function fixture(t, count, override = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'questboard-phases-'));
  const store = new Store(':memory:');
  const project = store.createProject({ name: '分阶段测试' }).id;
  const sessions = new Map();
  const driver = {
    name: 'Stub', phases: true, resume: true,
    async catalog() {
      return { defaultModel: 'first', models: [
        { id: 'first', efforts: [{ id: 'normal' }] },
        { id: 'other', efforts: [{ id: 'brief' }] },
      ] };
    },
    async create({ tools, model, effort }) {
      let turn;
      function connect(options, resumed) {
        const id = resumed ? options.id : 'session-' + sessions.size;
        if (!resumed) sessions.set(id, []);
        const history = sessions.get(id);
        const previousClosed = history.at(-1)?.closed;
        const output = Promise.withResolvers();
        return {
          id,
          async run(prompt, emit) {
            const read = tools.find(tool => tool.name === 'questboard_read');
            const { grant, reopenReason } = JSON.parse((await read.call({})).text);
            assert.equal(grant.readOnly, options.readOnly);
            turn = {
              ...options, resumed, previousClosed, closed: false, grant, reopenReason, prompt, model, effort,
              send: (answer = review) => output.resolve({ status: 'completed', answer: JSON.stringify(answer) }),
            };
            history.push(turn);
            emit('start', '进入阶段');
            return output.promise;
          },
          async interrupt() { output.resolve({ status: 'interrupted', answer: '' }); },
        };
      }
      return {
        open: options => connect(options, false),
        resume: options => connect(options, true),
        async close() { if (turn) turn.closed = true; },
      };
    },
  };
  const center = new Center(store, new Map([['stub', driver]]));
  center.start();
  t.after(async () => {
    await center.close();
    store.close();
    rmdirSync(cwd);
  });
  const command = (path, body = {}) => center.command('/api/center/' + path, { project, ...body });
  const snapshot = () => center.snapshot(project);
  await command('settings', { provider: 'stub', mode: 'hybrid', cwd, effort: 'normal' });
  const workers = [];
  for (let n = 0; n < count; n++) {
    const { id, revision } = store.create({ project, title: '任务 ' + n, description: '隔离测试' });
    await command('dispatch', { ticket: id, revision, dynamic: true, kind: 'auto', ...override });
    const job = () => snapshot().jobs.find(row => row.ticket === id);
    const turns = () => sessions.get('session-' + n);
    workers.push({
      job, turns,
      send: answer => turns().at(-1).send(answer),
      act: action => command('jobs/' + job().id + '/' + action),
      async phase(index, readOnly) {
        await waitFor(() => turns()?.[index]);
        const turn = turns()[index];
        assert.equal(turn.readOnly, readOnly);
        assert.equal(turn.resumed, index > 0);
        if (index) assert.equal(turn.previousClosed, true);
        else assert.equal(turn.save, true);
      },
    });
  }
  await command('start');
  await Promise.all(workers.map(w => w.phase(0, true)));
  assert.equal(snapshot().active, count);
  assert.equal(snapshot().ueActive, 0);
  return { workers, snapshot, command, store, sessions };
}

test('rework can reuse a thread with a new model and fresh grants or start a new one after acceptance', async t => {
  const { workers: [a], store, command, snapshot, sessions } = await fixture(t, 1);
  a.send(request(['Content/Scene.umap']));
  await a.phase(1, false);
  assert.equal(snapshot().ueActive, 1);
  a.send();
  await waitFor(() => a.job().status === 'review');
  const first = a.job();
  const ticket = first.ticket;
  const act = (action, text) => store.action(ticket, action, { actor: '验收人', text });
  const returned = act('reopen', '再次校对构图');
  const [offer] = snapshot().available;
  assert.equal(offer.resumeFrom, first.id);
  assert.ok(!('session' in offer));
  await command('dispatch', {
    ticket, revision: returned.revision, kind: 'once', dynamic: true,
    resumeFrom: offer.resumeFrom, model: 'other', effort: 'brief',
  });
  await a.phase(2, true);
  const next = a.job();
  assert.notEqual(next.id, first.id);
  assert.equal(next.resumeFrom, first.id);
  assert.equal(snapshot().jobs[1].status, 'returned');
  const turn = a.turns()[2];
  assert.deepEqual([turn.model, turn.effort], ['other', 'brief']);
  assert.equal(turn.reopenReason, '再次校对构图');
  assert.match(turn.prompt, /新一轮返工/);
  assert.doesNotMatch(turn.prompt, /再次校对构图/);
  assert.equal(turn.grant.phase, 0);
  assert.deepEqual(turn.grant.paths, []);
  assert.equal(turn.grant.ue, false);
  assert.equal(snapshot().ueActive, 0);
  a.send(request(['Source/Camera']));
  await a.phase(3, false);
  assert.equal(a.turns()[3].grant.phase, 1);
  assert.equal(a.turns()[3].model, 'other');
  assert.equal(a.turns()[3].effort, 'brief');
  assert.equal(sessions.size, 1);
  a.send();
  await waitFor(() => a.job().status === 'review');
  act('accept');
  const reopened = act('reopen', '补充关卡验收');
  assert.equal(snapshot().available[0].resumeFrom, next.id);
  await command('dispatch', { ticket, revision: reopened.revision, kind: 'auto', dynamic: true });
  await waitFor(() => sessions.get('session-1')?.length);
  const [fresh] = sessions.get('session-1');
  assert.equal(fresh.resumed, false);
  assert.equal(fresh.reopenReason, '补充关卡验收');
  assert.deepEqual([fresh.model, fresh.effort], ['first', 'normal']);
  assert.equal(snapshot().jobs[1].status, 'reopened');
  fresh.send();
  await waitFor(() => a.job().status === 'review');
  const third = a.job();
  act('reopen', '第三次退回');
  assert.equal(snapshot().available[0].resumeFrom, third.id);
});

test('a job override applies on start and every phase resume, leaving project defaults alone', async t => {
  const { workers: [a], snapshot } = await fixture(t, 1, { model: 'other', effort: 'brief' });
  a.send(request(['Source/A']));
  await a.phase(1, false);
  a.send();
  await waitFor(() => a.job().status === 'review');
  assert.deepEqual(a.turns().map(t => [t.model, t.effort]), [['other', 'brief'], ['other', 'brief']]);
  assert.equal(snapshot().settings.model, '');
  assert.equal(snapshot().settings.effort, 'normal');
});

test('read-only analysis runs in parallel and UE passes to the next agent before the first delivery', async t => {
  const { workers: [a, b], snapshot } = await fixture(t, 2);
  a.send(request([], true));
  await a.phase(1, true);
  assert.equal(a.turns()[1].grant.ue, true);
  assert.equal(a.turns()[0].title, '#001 任务 0');
  assert.equal(a.turns()[1].title, undefined);
  assert.doesNotMatch(a.turns()[0].prompt, /任务 0/);
  assert.equal(a.turns()[0].prompt, a.turns()[1].prompt);
  b.send(request([], true));
  await waitFor(() => b.job().request?.ue);
  assert.equal(b.job().status, 'running');
  assert.equal(snapshot().active, 1);
  assert.equal(snapshot().ueActive, 1);
  a.send(request());
  await Promise.all([a.phase(2, true), b.phase(1, true)]);
  assert.equal(a.turns()[2].grant.ue, false);
  assert.equal(a.job().status, 'running');
  assert.equal(snapshot().active, 2);
  assert.equal(snapshot().ueActive, 1);
  a.send();
  b.send();
  await waitFor(() => snapshot().jobs.every(job => job.status === 'review'));
  assert.equal(snapshot().ueActive, 0);
});

test('overlapping writes wait, unrelated writes proceed, and an explicit whole-project lock waits for both', async t => {
  const { workers: [a, b, c], snapshot } = await fixture(t, 3);
  a.send(request(['Source/A']));
  await a.phase(1, false);
  b.send(request(['source/a/file.cpp']));
  c.send(request(['Source/Another']));
  await c.phase(1, false);
  await waitFor(() => b.job().request?.paths.length);
  assert.equal(snapshot().active, 2);
  a.send(request([], false, true));
  await waitFor(() => a.job().request?.exclusive);
  await b.phase(1, false);
  c.send();
  await waitFor(() => c.job().status === 'review');
  assert.equal(a.turns().length, 2);
  b.send();
  await a.phase(2, false);
  a.send();
  await waitFor(() => snapshot().jobs.every(job => job.status === 'review'));
});

test('a renewed shared file stays with its owner while the editor is released, even without Git', async t => {
  const { workers: [a, b] } = await fixture(t, 2);
  a.send(request(['Source/X.cpp'], true));
  await a.phase(1, false);
  b.send(request(['Source/X.cpp']));
  await waitFor(() => b.job().request);
  a.send(request(['Source/X.cpp']));
  await a.phase(2, false);
  assert.deepEqual(b.job().waitingFor, [a.job().ticket]);
  a.send();
  await b.phase(1, false);
  b.send();
  await waitFor(() => b.job().status === 'review');
});

test('shared renewals survive read-only replanning, a repeated cycle and operator resume', async t => {
  const { workers: [a, b], snapshot } = await fixture(t, 2);
  const both = request(['A.txt', 'B.txt']);
  a.send(request(['A.txt']));
  b.send(request(['B.txt']));
  await Promise.all([a.phase(1, false), b.phase(1, false)]);
  a.send(both);
  await waitFor(() => a.job().request);
  b.send(both);
  await b.phase(2, true);
  assert.deepEqual(a.job().waitingFor, [b.job().ticket]);
  assert.deepEqual(b.job().assetLocks, ['B.txt']);
  assert.equal(a.turns().length, 2);

  b.send(both);
  await waitFor(() => b.job().status === 'held');
  assert.deepEqual(a.job().waitingFor, [b.job().ticket]);
  await b.act('resume');
  await b.phase(3, true);
  assert.deepEqual(b.job().assetLocks, ['B.txt']);
  b.send(request(['B.txt']));
  await b.phase(4, false);
  assert.equal(a.turns().length, 2);
  b.send();
  await a.phase(2, false);
  a.send();
  await waitFor(() => snapshot().jobs.every(j => j.status === 'review'));
  assert.ok(snapshot().jobs.every(j => !j.assetLocks.length));
});

test('a stopped renewal guards its unfinished shared file until explicit scope reduction', async t => {
  const { workers: [a, b, c] } = await fixture(t, 3);
  a.send(request(['Source']));
  b.send(request(['B.txt']));
  await Promise.all([a.phase(1, false), b.phase(1, false)]);
  a.send(request(['Source/X.cpp', 'B.txt']));
  await waitFor(() => a.job().request);
  await a.act('stop');
  c.send(request(['Source/X.cpp']));
  await waitFor(() => c.job().request);
  assert.deepEqual(c.job().waitingFor, [a.job().ticket]);
  await a.act('resume');
  await a.phase(2, true);
  a.send(request(['Source/Y.cpp']));
  await Promise.all([a.phase(3, false), c.phase(1, false)]);
  a.send();
  b.send();
  c.send();
  await waitFor(() => c.job().status === 'review');
});

test('upgrade preserves explicit shared renewals when a pending request is replaced', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'qb-renew-'));
  t.after(() => rmSync(cwd, { recursive: true }));
  const file = join(cwd, 'board.sqlite');
  const legacy = new Store(file);
  try {
    const project = legacy.createProject({ name: 'Game' }).id;
    const ticket = legacy.create({ project, title: 'A', description: 'A' });
    legacy.control((q, tx) => {
      const settings = { cwd, provider: 'stub', model: '', mode: 'hybrid' };
      q.save(project, settings);
      q.enqueue(ticket, { ...settings, kind: 'auto', paths: [], ue: false, dynamic: true }, tx.now);
      const [job] = q.current();
      tx.take(job);
      q.update(job, 'running', '', tx.now, 'session');
      q.db.exec('ALTER TABLE job_phases DROP COLUMN continuing');
      q.db.prepare('UPDATE job_phases SET request=? WHERE job=?')
        .run(JSON.stringify({ ...request(['A.txt', 'B.txt']), continuing: ['A.txt'] }), job.id);
    });
  } finally { legacy.close(); }
  const upgraded = new Store(file);
  try {
    upgraded.control((q, tx) => {
      const [job] = q.current();
      q.update(job, 'held', '', tx.now);
      const held = () => q.sharedLocks(q.current()).map(lock => lock.path);
      assert.deepEqual(held(), ['A.txt']);
      q.update(q.job(job.id), 'running', '', tx.now);
      q.release(q.job(job.id), tx.now, request([], false, true));
      assert.deepEqual(held(), ['A.txt']);
      q.update(q.job(job.id), 'handed', '', tx.now);
      assert.deepEqual(held(), []);
    });
  } finally { upgraded.close(); }
});

test('invalid resource requests never get a writable session', async t => {
  const { workers: [a, b, c], snapshot } = await fixture(t, 3);
  a.send(request(['../escape']));
  b.send({});
  c.send({ status: 'resources' });
  await waitFor(() => snapshot().jobs.every(job => job.status === 'held'));
  assert.deepEqual([a, b, c].map(w => w.turns().length), [1, 1, 1]);
  assert.equal(snapshot().active, 0);
  assert.equal(snapshot().ueActive, 0);
});

test('stopping a waiting agent removes it from contention without blocking other agents', async t => {
  const { workers: [a, b, c], snapshot } = await fixture(t, 3);
  a.send(request([], true));
  await a.phase(1, true);
  b.send(request([], true));
  c.send(request([], true));
  await waitFor(() => b.job().request?.ue && c.job().request?.ue);
  assert.equal(b.job().canStop, true);
  await b.act('stop');
  await waitFor(() => b.job().status === 'held');
  assert.equal(snapshot().active, 1);
  a.send();
  await c.phase(1, true);
  c.send();
  await waitFor(() => c.job().status === 'review');
  assert.equal(b.turns().length, 1);
  assert.equal(b.job().status, 'held');
  assert.equal(snapshot().ueActive, 0);
});

test('blocked work retains granted resources for human review until explicitly handed off', async t => {
  const { workers: [a, b], snapshot, command } = await fixture(t, 2);
  a.send(request(['Content/Maps'], true));
  await a.phase(1, false);
  b.send(request(['Content/Maps/valley.umap']));
  await waitFor(() => b.job().request?.paths.length);
  a.send({ status: 'blocked', result: '需要人工检查', verification: '实机待确认' });
  await waitFor(() => a.job().status === 'held');
  assert.equal(snapshot().ueActive, 1);
  assert.equal(snapshot().active, 0);
  assert.equal(b.turns().length, 1);
  await a.act('handoff');
  await command('start');
  await b.phase(1, false);
  assert.equal(snapshot().ueActive, 1);
  assert.equal(b.job().ue, true);
  b.send();
  await waitFor(() => b.job().status === 'review');
  assert.equal(snapshot().ueActive, 0);
});

test('binary UE assets require the UE lane and paused transitions release it before resume', async t => {
  const { workers: [a], snapshot, command } = await fixture(t, 1);
  a.send(request(['Content/Island.UMAP']));
  await a.phase(1, false);
  assert.equal(snapshot().ueActive, 1);
  await command('pause');
  a.send(request(['Docs/summary.md']));
  await waitFor(() => a.job().request);
  assert.equal(snapshot().ueActive, 0);
  assert.equal(snapshot().active, 0);
  assert.equal(a.turns().length, 2);
  await command('start');
  await a.phase(2, false);
  assert.equal(snapshot().ueActive, 0);
  a.send();
  await waitFor(() => a.job().status === 'review');
  assert.deepEqual(a.job().paths, []);
});
