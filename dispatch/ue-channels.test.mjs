import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { Center } from './center.mjs';
import { repo } from './fixture.mjs';
import { conflict, key } from './resources.mjs';

const defaults = { limit: 3, ueLimit: 2 };
const limits = ({ limit, ueCapacity }) => ({ limit, ueLimit: ueCapacity });

async function waitFor(check) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  assert.fail('Timed out waiting for ' + check);
}

// All worktrees, the queue and the "editor" live inside this test fixture.
// Turns expose the actual tools from the scheduler, and wait for the test driver.
async function fixture(t, engine = 'auto') {
  let cleanup;
  const r = repo({ after: fn => { cleanup = fn; } });
  if (engine === 'auto') {
    r.write('Test.uproject', '{}');
    r.git('add', 'Test.uproject');
    r.git('commit', '-qm', 'UE project');
  }
  const turns = new Map();
  const provider = {
    name: 'Offline', phases: true, resume: true,
    async create({ cwd, tools, mcpPort }) {
      const result = Promise.withResolvers();
      const call = async (name, args) => JSON.parse((await tools.find(t => t.name === name).call(args)).text);
      const open = ({ id = 'session-' + turns.size }) => ({
        id,
        async run() {
          await assert.rejects(call('questboard_build_slot', { action: 'acquire' }), { status: 409 });
          const { ticket, grant } = await call('questboard_read', {});
          const send = answer => result.resolve({ status: 'completed', answer: JSON.stringify(answer) });
          turns.set(ticket, {
            cwd, grant, mcpPort,
            slot: action => call('questboard_build_slot', { action }),
            request: (paths, ue) => send({ status: 'resources', paths, ue, exclusive: false, reason: 'Next phase' }),
            finish: (...files) => send({ status: 'review', result: 'Done', verification: 'Verified', files }),
          });
          return result.promise;
        },
        async interrupt() { result.resolve({ status: 'interrupted' }); },
      });
      return { open, resume: open, async close() {} };
    },
  };
  const store = new Store(':memory:');
  const project = store.createProject({ name: 'UE' }).id;
  const center = new Center(store, new Map([['codex', provider]]), new Map([[key(r.cwd), { auto: false }]]));
  center.start();
  t.after(async () => { await center.close(); store.close(); cleanup(); });
  const command = (action, body = {}) => center.command('/api/center/' + action, { project, cwd: r.cwd, ...body });
  await command('settings', { mode: 'hybrid', provider: 'codex', engine, isolated: true, gitCommit: true });
  const snapshot = () => center.snapshot(project);
  const job = ticket => snapshot().jobs.find(j => j.ticket === ticket);
  const dispatch = async (title, paths, ue = true) => {
    const { id, revision } = store.create({ project, title, description: title });
    await command('dispatch', { ticket: id, revision, kind: 'once', ...(paths ? { paths, ue } : { dynamic: true }) });
    return id;
  };
  const act = (ticket, action) => command('jobs/' + job(ticket).id + '/' + action);
  const turn = (ticket, phase) => waitFor(() => {
    const current = job(ticket);
    if (['held', 'failed'].includes(current.status)) assert.fail(current.reason);
    const v = turns.get(ticket);
    return v && (phase == null || phase === v.grant.phase) && v;
  });
  const checkPort = (ticket, v) => {
    const port = job(ticket).mcpPort;
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535 && port !== 3000);
    assert.equal(v.mcpPort, port);
    assert.equal(v.grant.mcpPort, port);
    assert.equal(v.grant.mcpUrl, 'http://127.0.0.1:' + port + '/mcp');
    assert.equal(v.grant.buildSlot, 'questboard_build_slot');
    assert.ok(v.grant.uePython.endsWith('ue-client.py'));
    assert.equal(v.grant.workspace.path, v.cwd);
    assert.notEqual(v.cwd, r.cwd);
    return port;
  };
  return { ...r, command, snapshot, job, dispatch, act, turn, checkPort };
}

test('scheduler limits are instance-wide, validated, revision checked and persistent', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qb-limits-'));
  const path = join(dir, 'limits.sqlite');
  let store = new Store(path);
  let center = new Center(store, new Map());
  const project = store.createProject({ name: 'One' }).id;
  const other = store.createProject({ name: 'Two' }).id;
  t.after(async () => { await center.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const save = (limit, ueLimit, previous = defaults) =>
    center.command('/api/center/limits', { project, limit, ueLimit, previous });
  assert.deepEqual(limits(center.snapshot(project)), defaults);
  for (const [limit, ueLimit] of [[0, 1], [33, 2], [4.5, 2], ['4', 1], [3, 0], [32, 17], [4, 1.5]]) {
    await assert.rejects(save(limit, ueLimit), { status: 400 });
  }
  await save(32, 16);
  await assert.rejects(save(3, 1), { status: 409 });
  assert.deepEqual(limits(center.snapshot(other)), { limit: 32, ueLimit: 16 });
  await center.close();
  store.close();
  store = new Store(path);
  center = new Center(store, new Map());
  assert.deepEqual(limits(center.snapshot(project)), { limit: 32, ueLimit: 16 });
  await save(1, 1, { limit: 32, ueLimit: 16 });
  assert.deepEqual(limits(center.snapshot(other)), { limit: 1, ueLimit: 1 });
});

test('old project settings detect UE for new jobs, pre-upgrade Codex threads retain exclusive builds', t => {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), 'qb-ue-upgrade-'));
  const store = new Store(':memory:');
  t.after(() => { store.close(); rmSync(cwd, { recursive: true }); });
  const project = store.createProject({ name: 'Old project' }).id;
  const options = { cwd, isolated: true, gitCommit: true, provider: 'codex', mode: 'hybrid',
    model: '', kind: 'once', paths: ['Source'], ue: true };
  store.control(q => q.save(project, options));
  const tickets = ['Before', 'After', 'Rework'].map(title => store.create({ project, title, description: title }));
  store.control((q, tx) => {
    q.enqueue(tickets[0], options, tx.now);
    const [old] = q.current();
    q.update(old, 'review', '', tx.now, 'old-session');
    writeFileSync(join(cwd, 'Demo.uproject'), '{}');
    q.enqueue(tickets[1], options, tx.now);
    q.enqueue(tickets[2], { ...options, resumeFrom: old.id }, tx.now);
    const [fresh, resumed] = q.current();
    assert.equal(q.job(old.id).engineProfile, 'auto');
    assert.equal(fresh.engineProfile, 'unreal');
    assert.equal(fresh.legacyBuild, 0);
    assert.equal(resumed.legacyBuild, 1);
    assert.ok(conflict(fresh, resumed));
    q.update(resumed, 'starting', '', tx.now);
    assert.equal(q.reservePort(resumed, 3088), true);
    assert.equal(q.job(resumed.id).building, 1);
    q.update(q.job(resumed.id), 'review', '', tx.now);
    assert.equal(q.job(resumed.id).mcpPort, null);
  });
});

test('shared workspaces, ambiguous engines and non-UE editors still require exclusive editor access', () => {
  const a = { project: 1, cwd: 'Project', paths: ['Source/A.cpp'], ue: true, isolated: true, engineProfile: 'unreal' };
  const b = { ...a, paths: ['Source/B.cpp'] };
  for (const change of [{ isolated: false }, { engineProfile: 'auto' }, { engineProfile: 'unity' },
    { engineProfile: 'godot' }, { engineProfile: 'generic' }]) {
    assert.ok(conflict({ ...a, ...change }, { ...b, ...change }));
  }
  assert.ok(conflict(a, { ...b, isolated: false }));
  assert.ok(conflict(a, { ...b, engineProfile: 'auto' }));
  assert.ok(conflict(a, { ...b, paths: [], exclusive: true }));
  assert.ok(conflict(a, { ...b, status: 'running' })); // A legacy job has no port lease.
  assert.equal(conflict(a, { ...b, status: 'running', mcpPort: 32001 }), '');
  assert.ok(conflict({ ...a, channelRoots: 'Tools' }, { ...b, channelRoots: 'Tools/Cache' }));
  const channelRoots = 'Cache/UnrealBuildTool\nCache/UnrealEngine/Intermediate/Build';
  assert.equal(conflict({ ...a, channelRoots }, { ...b, channelRoots }), '');
  const other = { ...b, project: 2, cwd: 'Another/Game', channelRoots };
  assert.equal(conflict({ ...a, channelRoots }, other), '');
  assert.ok(conflict({ ...a, channelRoots: 'Cache' }, other));
  assert.ok(conflict({ ...a, channelRoots }, { ...other, legacyBuild: true }));
});

test('UE worktrees reserve separate ports, share one build slot and drain after a limit reduction', async t => {
  const q = await fixture(t);
  assert.equal(q.snapshot().settings.engineProfile, 'unreal');
  assert.equal(q.snapshot().ueLimit, 2);
  const a = await q.dispatch('Level', ['Content/L.umap'], false);
  const same = await q.dispatch('Same level', ['content/l.umap']);
  const all = await q.dispatch('Exclusive', []);
  const b = await q.dispatch('Second editor', ['Source/B.cpp']);
  const c = await q.dispatch('Waiting editor', ['Source/A.cpp']);
  const text = await q.dispatch('Readme', ['notes.md'], false);
  await q.command('start');
  const first = await q.turn(a), second = await q.turn(b), writer = await q.turn(text);
  assert.equal(q.snapshot().active, 3);
  assert.equal(q.snapshot().ueActive, 2);
  assert.notEqual(first.cwd, second.cwd);
  const firstPort = q.checkPort(a, first), secondPort = q.checkPort(b, second);
  assert.notEqual(firstPort, secondPort);
  assert.ok(!writer.mcpPort && !writer.grant.mcpPort);
  await assert.rejects(writer.slot('acquire'), { status: 409 });
  for (const id of [same, all, c]) assert.equal(q.job(id).status, 'queued');
  await q.act(same, 'cancel');
  await q.act(all, 'cancel');
  assert.equal((await first.slot('acquire')).acquired, true);
  assert.equal((await second.slot('acquire')).acquired, false);
  await first.slot('release');
  assert.equal((await second.slot('acquire')).acquired, true);
  await second.slot('release');
  await q.command('limits', { limit: 1, ueLimit: 1, previous: defaults });
  assert.deepEqual(limits(q.snapshot()), { limit: 1, ueLimit: 1 });
  assert.equal(q.snapshot().ueLimit, 1);
  assert.equal(q.snapshot().active, 3);
  assert.equal(q.snapshot().ueActive, 2);
  assert.equal(q.checkPort(a, first), firstPort);
  assert.equal(q.checkPort(b, second), secondPort);
  first.finish();
  writer.finish();
  await waitFor(() => q.job(a).status === 'review' && q.job(text).status === 'review');
  assert.ok(!q.job(a).mcpPort);
  assert.equal(q.snapshot().ueActive, 1);
  assert.equal(q.job(c).status, 'queued');
  await q.act(b, 'stop');
  await waitFor(() => q.job(b).status === 'held');
  assert.equal(q.checkPort(b, second), secondPort);
  assert.equal(q.snapshot().ueActive, 1);
  assert.equal(q.job(c).status, 'queued');
  await q.act(b, 'handoff');
  assert.equal(q.snapshot().ueActive, 0);
  assert.ok(!q.job(b).mcpPort);
  await q.command('start');
  const third = await q.turn(c);
  q.checkPort(c, third);
  third.finish();
  await waitFor(() => q.job(c).status === 'review');
  assert.equal(q.snapshot().ueActive, 0);
});

test('dynamic UE access releases its channel and excludes verification and publication even with a spare slot', async t => {
  const q = await fixture(t, 'unreal');
  const file = 'Source/A.cpp';
  const delivery = await q.dispatch('Delivery', [file]);
  const dynamic = await q.dispatch('Dynamic');
  const version = async state => {
    const row = (await q.command('work/list')).items.find(v => v.ticket === delivery);
    if (row?.state === 'blocked') assert.fail(row.reason);
    return row?.state === state && row;
  };
  const op = (v, action) => q.command('work/' + action, { job: v.job, revision: v.revision, updated: v.updated,
    candidate: v.plan.candidate, actor: 'Tester', note: 'Verified' });
  await q.command('start');
  const writer = await q.turn(delivery);
  const analysis = await q.turn(dynamic);
  assert.ok(!analysis.mcpPort && !analysis.grant.mcpPort);
  await assert.rejects(analysis.slot('acquire'), { status: 409 });
  analysis.request(['Source/B.cpp'], true);
  const editor = await q.turn(dynamic, 1);
  assert.notEqual(q.checkPort(dynamic, editor), q.checkPort(delivery, writer));
  q.write(file, 'new code', writer.cwd);
  writer.finish(file);
  const ready = await waitFor(() => version('ready'));
  assert.equal(q.snapshot().ueActive, 1);
  await assert.rejects(op(ready, 'load'), { status: 409 });
  editor.request([], false);
  const read = await q.turn(dynamic, 2);
  assert.ok(!read.mcpPort && !read.grant.mcpPort && !q.job(dynamic).mcpPort);
  await assert.rejects(editor.slot('acquire'), { status: 409 });
  await assert.rejects(read.slot('acquire'), { status: 409 });
  assert.equal(q.snapshot().ueActive, 0);
  await op(ready, 'load');
  const testing = await version('testing');
  const waiting = await q.dispatch('Waiting for verification', ['notes.md']);
  assert.equal(q.job(waiting).status, 'queued');
  await op(testing, 'pass');
  const active = await q.turn(waiting);
  const passed = await version('passed');
  await assert.rejects(op(passed, 'publish'), { status: 409 });
  assert.notEqual(q.read(file), 'new code');
  active.finish();
  read.finish();
  await waitFor(() => q.job(waiting).status === 'review' && q.job(dynamic).status === 'review');
  await op(passed, 'publish');
  assert.equal(q.read(file), 'new code');
});

test('an editor still listening after a turn prevents delivery and keeps its port reserved', async t => {
  const q = await fixture(t);
  const ticket = await q.dispatch('Editor still open', ['Source/A.cpp']);
  await q.command('start');
  const turn = await q.turn(ticket);
  const port = q.checkPort(ticket, turn);
  const editor = createServer(socket => socket.destroy());
  editor.listen({ host: '127.0.0.1', port, exclusive: true });
  await once(editor, 'listening');
  try {
    turn.finish();
    await waitFor(() => q.job(ticket).status === 'held');
    assert.match(q.job(ticket).reason, /MCP.*端口/);
    assert.equal(q.job(ticket).mcpPort, port);
    await assert.rejects(q.act(ticket, 'handoff'), { status: 409 });
    const other = await q.dispatch('Another editor', ['Source/B.cpp']);
    assert.notEqual(q.checkPort(other, await q.turn(other)), port);
  } finally {
    await new Promise(resolve => editor.close(resolve));
  }
  await q.act(ticket, 'handoff');
  assert.ok(!q.job(ticket).mcpPort);
});
