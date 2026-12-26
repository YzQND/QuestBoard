import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Center } from './center.mjs';
import { repo } from './fixture.mjs';
import { key } from './resources.mjs';

const review = (...files) => ({ status: 'review', files, result: '已实现', verification: '单项通过' });
const claim = (paths, ue = false) => ({ status: 'resources', paths, ue, exclusive: false, reason: '需要进入开发阶段' });
const actor = '制作人';

async function setup(t, { automatic = false } = {}) {
  let cleanup;
  const r = repo({ after: fn => { cleanup = fn; } });
  const { cwd, dir } = r;
  const path = join(dir, 'queue.sqlite');
  let store = new Store(path);
  const project = store.createProject({ name: '隔离测试' }).id;
  const turns = new Map();
  let counter = 0;
  const provider = {
    name: 'Offline', resume: true, phases: true,
    async create({ cwd: base, tools }) {
      const result = Promise.withResolvers();
      function open({ cwd, id = 'thread-' + (++counter), readOnly }) {
        assert.equal(base, cwd);
        assert.notEqual(cwd, r.cwd);
        return { id, async run(prompt) {
          assert.match(prompt, /QuestBoardForAgent\.md/);
          assert.doesNotMatch(prompt, /grant\.workspace|独立 Git 工作区|questboard_source|等待期间资产已更新/);
          const { ticket, grant, handoff } = JSON.parse((await tools.find(tool => tool.name === 'questboard_read').call({})).text);
          assert.equal(grant.workspace.path, cwd);
          assert.equal(readOnly, grant.readOnly);
          const source = tools.find(tool => tool.name === 'questboard_source');
          turns.set(ticket, { cwd, id, grant, source, handoff, send(answer) {
            turns.delete(ticket);
            result.resolve({ status: 'completed', answer: JSON.stringify(answer) });
          } });
          return result.promise;
        } };
      }
      return { open, resume: open, async close() {} };
    },
  };
  const validators = new Map();
  // Keep explicit manual checkpoints for the tests that exercise operator controls.
  if (!automatic) validators.set(key(cwd), { auto: false, program: process.execPath, args: ['-e', 'process.exit(0)'] });
  const makeCenter = () => new Center(store, new Map([['demo', provider]]), validators);
  let center = makeCenter();
  center.start();
  const restart = async () => {
    await center.close();
    store.close();
    store = new Store(path);
    center = makeCenter();
    center.start();
  };
  t.after(async () => { await center.close(); store.close(); cleanup(); });
  const call = (action, payload = {}) => center.command('/api/center/' + action, { project, cwd, ...payload });
  const save = { provider: 'demo', mode: 'hybrid', isolated: true, gitCommit: true, network: false };
  await call('settings', save);
  assert.equal(center.snapshot(project).settings.isolated, true);
  const create = title => store.create({ project, title, description: title + '的原始描述', acceptance: '保留已有行为' }).id;
  const dispatch = (ticket, options = {}) => call('dispatch', { ticket, revision: store.get(ticket).revision,
    kind: 'once', dynamic: true, ...options });
  const list = () => call('work/list');
  const item = async ticket => (await list()).items.find(v => v.ticket === ticket && !['merged','abandoned'].includes(v.state));
  const wait = async (ticket, state) => {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      if (!state && turns.has(ticket)) return turns.get(ticket);
      const v = state === 'merged'
        ? (await list()).items.find(v => v.ticket === ticket && v.state === 'merged')
        : await item(ticket);
      if (state && v?.state === state) return v;
      const j = center.snapshot(project).jobs.find(j => j.ticket === ticket);
      if (['failed', 'held'].includes(j?.status) || v?.state === 'blocked') assert.fail(j.reason + ' / ' + v?.reason);
      await sleep(60);
    }
    assert.fail('timeout ' + (state || 'turn') + ' ' + JSON.stringify(await item(ticket)));
  };
  const op = (v, action, extra = {}) => call('work/' + action, { job: v.job, revision: v.revision, updated: v.updated,
    candidate: v.plan?.candidate, actor, ...extra });
  const approve = async v => {
    await op(v, 'load');
    const test = await item(v.ticket);
    await op(test, 'pass', { note: '组合通过' });
    return op(await item(v.ticket), 'publish');
  };
  await call('start');
  return { ...r, get store() { return store; }, project, get center() { return center; },
    dispatch, create, wait, list, item, op, approve, call, save, turns, validators, restart };
}

// The follower needs neither the editor nor the first writer's files. Its
// checkout must not exist until it can start against the published revision.
async function queueFollower(q) {
  const ticket = q.create('等待最新主线');
  await q.dispatch(ticket, { dynamic: false, paths: ['notes.md'], ue: false });
  const { directory } = await q.list();
  function waiting() {
    q.center.pump();
    const state = q.center.snapshot(q.project);
    const job = state.jobs.find(j => j.ticket === ticket);
    assert.equal(state.active, 1);
    assert.equal(state.agentSlots.length, 1);
    assert.equal(job.status, 'queued', job.reason);
    assert.equal(q.store.get(ticket).status, 'open');
    assert.equal(q.turns.has(ticket), false);
    assert.equal(existsSync(join(directory, 'job-' + job.id)), false);
  }
  async function started(commit, file, expected) {
    const turn = await q.wait(ticket);
    assert.equal(turn.grant.workspace.base, commit);
    assert.equal(q.read(file, turn.cwd), expected);
    turn.send(review());
    await q.wait(ticket, 'empty');
    const state = q.center.snapshot(q.project);
    assert.equal(state.active, 0);
    assert.deepEqual(state.agentSlots, []);
  }
  waiting();
  return { waiting, started };
}

test('agent slot follows one delivery through phases, restart, return and publish retry until merge, before acceptance', async t => {
  const q = await setup(t);
  await q.call('limits', { limit: 1, ueLimit: 1 });
  const ticket = q.create('返工保留名额'), file = 'Source/B.cpp';
  await q.dispatch(ticket);
  const start = await q.wait(ticket);
  const follower = await queueFollower(q);
  start.send(claim([file]));
  const edit = await q.wait(ticket);
  assert.equal(edit.id, start.id);
  assert.equal(edit.cwd, start.cwd);
  q.write(file, 'first draft', edit.cwd);
  edit.send(review(file));
  const initial = await q.wait(ticket, 'ready');
  follower.waiting();
  await q.restart();
  await q.call('start');
  follower.waiting();
  q.store.action(ticket, 'reopen', { actor, text: '合入前修改' });
  follower.waiting();
  await q.dispatch(ticket, { dynamic: false, paths: [file], ue: false, resumeFrom: initial.job });
  const rework = await q.wait(ticket);
  assert.equal(rework.id, start.id);
  assert.equal(rework.cwd, start.cwd);
  assert.equal(q.read(file, rework.cwd), 'first draft');
  follower.waiting();
  q.write(file, 'final version', rework.cwd);
  rework.send(review(file));
  await q.op(await q.wait(ticket, 'ready'), 'load');
  follower.waiting();
  await q.op(await q.item(ticket), 'pass', { note: '第二轮通过' });
  const passed = await q.item(ticket);
  follower.waiting();
  q.write('.git/index.lock', 'other process');
  try {
    await assert.rejects(q.op(passed, 'publish'), /占用/);
    assert.equal(q.git('rev-parse', 'HEAD'), passed.plan.target);
    follower.waiting();
  } finally {
    unlinkSync(join(q.cwd, '.git/index.lock'));
  }
  const retry = await q.item(ticket);
  assert.equal(retry.state, 'passed');
  await q.op(retry, 'publish');
  await follower.started(passed.plan.candidate, file, 'final version');
  assert.equal(q.store.get(ticket).status, 'review');
  assert.equal(q.store.get(ticket).events.filter(e => e.action === 'merge').length, 1);
});

test('interrupted publication protects the applied candidate and blocks new checkouts until reconciliation', async t => {
  const q = await setup(t);
  const ticket = q.create('合入中断'), file = 'Art/Splash.png';
  await q.dispatch(ticket, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(ticket);
  q.write(file, 'splash', turn.cwd);
  turn.send(review(file));
  await q.op(await q.wait(ticket, 'ready'), 'load');
  await q.op(await q.item(ticket), 'pass', { note: '通过' });
  const passed = await q.item(ticket);
  // Power loss after the branch advanced, before the SQLite transaction.
  q.store.control((s, tx) => s.versions.edit(s.versions.get(passed.job), 'publishing', {}, tx.now));
  q.git('merge', '--ff-only', passed.plan.candidate);
  await q.restart();
  await q.call('start');
  const follower = q.create('等待入账');
  await q.dispatch(follower);
  const pending = await q.wait(ticket, 'passed');
  assert.ok(pending.interrupted);
  assert.equal(q.center.snapshot(q.project).jobs.find(j => j.ticket === follower).status, 'queued');
  await assert.rejects(q.op(pending, 'withdraw', { confirm: pending.tip }), /已进入目标分支/);
  await assert.rejects(q.op(pending, 'retry'), /已进入目标分支/);
  assert.throws(() => q.store.action(ticket, 'reopen', { actor, text: '返工' }), /重试合入/);
  assert.deepEqual(retained(q, ticket), [file]);
  await q.op(pending, 'publish');
  const next = await q.wait(follower);
  assert.equal(q.read(file, next.cwd), 'splash');
  assert.equal(q.git('rev-parse', 'HEAD'), passed.plan.candidate);
  assert.equal(q.store.get(ticket).events.filter(e => e.action === 'merge').length, 1);
  assert.deepEqual(retained(q, ticket), []);
  next.send(review());
  await q.wait(follower, 'empty');
});

test('agent slot persists after a failed UE main build, retry builds the same commit once without another merge', async t => {
  const q = await setup(t, { automatic: true });
  addUE(q);
  useMainBuilder(q, 42);
  await q.call('limits', { limit: 1, ueLimit: 1 });
  const ticket = q.create('合入后编译失败'), file = 'Source/A.cpp';
  await q.dispatch(ticket, { dynamic: false, paths: [file], ue: true });
  const edit = await q.wait(ticket);
  const follower = await queueFollower(q);
  q.write(file, 'compiled change', edit.cwd);
  edit.send(review(file));
  const merged = await q.wait(ticket, 'merged');
  assert.equal(merged.mainBuild.state, 'failed');
  assert.equal(merged.canRetryBuild, true);
  assert.equal(q.git('rev-parse', 'HEAD'), merged.merged);
  follower.waiting();
  // Simulate a retry whose owner disappeared before reporting a stopped process.
  const id = q.store.control(s => s.holdWrite(q.project, 'build', merged.job, q.cwd));
  await assert.rejects(q.call('release-write', { id, confirmed: true }), { status: 409 });
  await q.restart();
  useMainBuilder(q, 0);
  await q.call('start');
  follower.waiting();
  const pending = await q.wait(ticket, 'merged');
  const held = q.center.snapshot(q.project).uncertainWrites;
  assert.equal(held[0].id, id);
  assert.equal(held[0].kind, 'build');
  assert.equal(q.store.control(s => s.canWriteChat(q.project, q.cwd)), false);
  await assert.rejects(q.op(pending, 'retry-build'), { status: 409 });
  await assert.rejects(q.call('work/save', { path: 'notes.md', text: 'old', version: null }), /写入/);
  await assert.rejects(q.call('release-write', { id }), { status: 400 });
  await q.call('release-write', { id, confirmed: true });
  await assert.rejects(q.call('release-write', { id, confirmed: true }), { status: 409 });
  assert.equal(pending.canRetryBuild, true);
  const retry = q.op(pending, 'retry-build');
  follower.waiting();
  await retry;
  await follower.started(merged.merged, file, 'compiled change');
  const rebuilt = await q.wait(ticket, 'merged');
  assert.equal(rebuilt.mainBuild.state, 'succeeded');
  assert.ok(!rebuilt.canRetryBuild);
  assert.equal(rebuilt.merged, merged.merged);
  assert.equal(q.git('rev-parse', 'HEAD'), merged.merged);
  assert.equal(q.store.get(ticket).status, 'review');
  assert.equal(q.store.get(ticket).events.filter(e => e.action === 'merge').length, 1);
  await assert.rejects(q.op(rebuilt, 'retry-build'));
  const runs = q.read('Saved/main-build.jsonl').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(runs.map(r => [r.head, r.candidate, r.source]),
    Array(2).fill([merged.merged, merged.merged, 'compiled change']));
});

test('agent slot is reused by a repair of a failed main build and released when its descendant builds', async t => {
  const q = await setup(t, { automatic: true });
  addUE(q);
  useMainBuilder(q, 42);
  await q.call('limits', { limit: 1, ueLimit: 1 });
  const ticket = q.create('退回修正编译错误'), file = 'Source/A.cpp';
  const options = { dynamic: false, paths: [file], ue: true };
  await q.dispatch(ticket, options);
  const first = await q.wait(ticket);
  const follower = await queueFollower(q);
  q.write(file, 'broken code', first.cwd);
  first.send(review(file));
  const failed = await q.wait(ticket, 'merged');
  assert.equal(failed.mainBuild.state, 'failed');
  assert.throws(() => q.store.action(ticket, 'accept', { actor }), /编译/);
  q.store.action(ticket, 'reopen', { actor, text: '请修复编译错误' });
  follower.waiting();
  useMainBuilder(q, 0);
  await q.dispatch(ticket, { ...options, resumeFrom: failed.job });
  const fix = await q.wait(ticket);
  const { job } = await q.item(ticket);
  assert.equal(fix.id, first.id);
  assert.notEqual(fix.cwd, first.cwd);
  assert.equal(fix.grant.workspace.base, failed.merged);
  assert.equal(q.read(file, fix.cwd), 'broken code');
  follower.waiting();
  q.write(file, 'fixed code', fix.cwd);
  fix.send(review(file));
  const repaired = await awaitHistory(q, job, row => !!row?.merged);
  await follower.started(repaired.merged, file, 'fixed code');
  const { items } = await q.list();
  const original = items.find(v => v.job === failed.job);
  const latest = items.find(v => v.job === job);
  assert.equal(q.git('rev-parse', repaired.merged + '^'), failed.merged);
  assert.equal(original.mainBuild.commit, repaired.merged);
  assert.equal(original.mainBuild.state, 'succeeded');
  assert.equal(original.canRetryBuild, false);
  assert.equal(latest.mainBuild.state, 'succeeded');
  assert.equal(latest.awaitingAcceptance, true);
  const runs = q.read('Saved/main-build.jsonl').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(runs.map(r => [r.head, r.source]), [[failed.merged, 'broken code'], [repaired.merged, 'fixed code']]);
  assert.equal(q.store.action(ticket, 'accept', { actor }).status, 'done');
  q.store.action(ticket, 'reopen', { actor, text: '下一轮' });
  assert.equal(q.center.snapshot(q.project).available.find(row => row.id === ticket).resumeFrom, job);
  await q.dispatch(ticket, { ...options, resumeFrom: job });
  const continued = await q.wait(ticket);
  assert.equal(continued.id, first.id);
  assert.equal(continued.grant.workspace.base, repaired.merged);
  continued.send(review());
  await q.wait(ticket, 'empty');
});

async function deliver(q, ticket, file, contents, resumeFrom) {
  await q.dispatch(ticket, { dynamic: false, paths: [file], ue: false, resumeFrom });
  const turn = await q.wait(ticket);
  q.write(file, contents, turn.cwd);
  turn.send(review(file));
  const ready = await q.wait(ticket, 'ready');
  await q.approve(ready);
  q.store.action(ticket, 'accept', { actor });
  return { ...ready, session: turn.id };
}

test('a failed UE build after an undo blocks work and acceptance without consuming an Agent slot', async t => {
  const q = await setup(t);
  addUE(q);
  useMainBuilder(q, 0);
  const ticket = q.create('原始代码');
  const first = await deliver(q, ticket, 'Source/A.cpp', 'updated');
  await cacheResult(q, first.job);
  const body = { ticket, mode: 'latest', actor };
  const { token } = await q.call('work/history-preview', body);
  const undo = await q.call('work/history-apply', { ...body, token });
  useMainBuilder(q, 42);
  await q.approve(await q.wait(undo.ticket, 'ready'));
  const failed = await q.wait(undo.ticket, 'merged');
  assert.equal(failed.mainBuild.state, 'failed');
  assert.ok(failed.canRetryBuild);
  assert.equal(failed.holdsSlot, false);
  assert.throws(() => q.store.action(undo.ticket, 'accept', { actor }), /编译/);
  const follower = q.create('后续变更');
  assert.throws(() => q.store.action(follower, 'claim', { actor }), /编译/);
  await q.dispatch(follower);
  const snap = q.center.snapshot(q.project);
  assert.equal(snap.active, 0);
  assert.deepEqual(snap.jobs.find(row => row.ticket === follower).waitingFor, [undo.ticket]);
  useMainBuilder(q, 0);
  await q.op(failed, 'retry-build');
  const turn = await q.wait(follower);
  assert.equal(turn.grant.workspace.base, failed.merged);
  assert.equal(q.store.action(undo.ticket, 'accept', { actor }).status, 'done');
  turn.send(review());
  await q.wait(follower, 'empty');
});

async function awaitHistory(q, job, predicate) {
  let row;
  for (let i = 0; i < 600; ++i) {
    q.center.pump();
    row = (await q.call('work/history')).items.find(item => item.job === job);
    if (predicate(row)) return row;
    await sleep(100);
  }
  assert.fail('history timeout ' + JSON.stringify(row));
}

test('history retention is per project, pinned and busy worktrees survive, retirement keeps resume across restart', async t => {
  const q = await setup(t);
  const retention = { autoRecycle: true, retentionDays: 3 };
  assert.deepEqual(q.center.snapshot(q.project).retention, retention);
  await assert.rejects(q.call('retention', { ...retention, retentionDays: -1 }), /保留天数/);
  const id = q.create('保留和续接');
  const first = await deliver(q, id, 'Source/B.cpp', 'original');
  await cacheResult(q, first.job);
  const item = (await q.call('work/history')).items[0];
  assert.equal(item.dueAt - item.acceptedAt, 3 * 86400000);
  const stamp = { job: item.job, updated: item.updated };
  await q.call('work/pin', { ...stamp, pinned: true });
  await assert.rejects(q.call('work/pin', { ...stamp, pinned: false }), /已变化/);
  await q.call('retention', { ...retention, previous: retention, retentionDays: 0 });
  await assert.rejects(q.call('retention', { ...retention, previous: retention }), /设置已更新/);
  const other = q.store.createProject({ name: '独立设置' });
  assert.deepEqual(q.center.snapshot(other.id).retention, retention);
  const active = q.create('正在运行');
  await q.dispatch(active, { dynamic: false, paths: ['notes.md'], ue: false });
  const pending = await q.wait(active);
  const pinned = (await q.call('work/history')).items[0];
  assert.ok(pinned.pinned && existsSync(first.task.path));
  await q.call('work/pin', { job: item.job, updated: pinned.updated, pinned: false });
  assert.equal(q.center.workshop.recycling, undefined);
  q.write('Saved/QA/source.blend', 'unique', first.task.path);
  pending.send(review());
  await q.wait(active, 'empty');
  await q.call('retention', { autoRecycle: true, retentionDays: 0 });
  const row = await awaitHistory(q, first.job, v => v.recycle?.state && v.recycle.state !== 'running');
  assert.equal(row.recycle.state, 'done', row.recycle.reason);
  assert.equal(existsSync(first.task.path), false);
  assert.equal(q.read('Saved/QA/source.blend', row.recycle.archive), 'unique');
  assert.equal(q.git('rev-parse', first.task.name), first.tip);
  assert.ok(row.retiredAt && row.canUndo && q.store.get(id).hasHistory);
  await q.restart();
  assert.equal(q.center.snapshot(q.project).retention.retentionDays, 0);
  q.store.action(id, 'reopen', { actor, text: '继续' });
  assert.equal(q.center.snapshot(q.project).available.find(t => t.id === id).resumeFrom, first.job);
  q.write('notes.md', 'fresh head');
  q.git('commit', '-am', 'next');
  await q.dispatch(id, { dynamic: false, paths: ['Source/B.cpp'], ue: false, resumeFrom: first.job });
  await q.call('start');
  const next = await q.wait(id);
  assert.equal(next.id, first.session);
  assert.equal(next.handoff.job, first.job);
  assert.equal(next.handoff.merged, first.plan.candidate);
  assert.deepEqual(next.handoff.files, ['Source/B.cpp']);
  assert.match(next.handoff.summary, /已实现/);
  assert.notEqual(next.cwd, first.task.path);
  assert.equal(q.read('notes.md', next.cwd), 'fresh head');
  next.send(review());
  await q.wait(id, 'empty');
});

test('history undo and redo across retired rounds use new manual deliveries and leave the original conversation intact', async t => {
  const q = await setup(t);
  const ticket = q.create('两轮合入');
  const opts = { ticket, mode: 'all', actor };
  const first = await deliver(q, ticket, 'Source/B.cpp', 'one');
  await cacheResult(q, first.job);
  q.store.action(ticket, 'reopen', { actor, text: '第二轮' });
  const last = await deliver(q, ticket, 'Source/B.cpp', 'two', first.job);
  await cacheResult(q, last.job);
  assert.equal(first.session, last.session);
  for (const v of (await q.list()).items) await q.op(v, 'retire', { confirm: v.tip });
  assert.ok((await q.call('work/history')).items.every(v => v.retiredAt && v.canUndo));
  const preview = body => q.call('work/history-preview', body);
  const apply = (body, token) => q.call('work/history-apply', { ...body, token });
  assert.deepEqual((await preview({ ...opts, mode: 'latest' })).jobs, [last.job]);
  const original = await preview(opts);
  assert.deepEqual(original.jobs, [last.job, first.job]);
  assert.deepEqual(original.files, ['Source/B.cpp']);
  await assert.rejects(apply({ ...opts, mode: 'job', job: last.job }, original.token), /预览/);
  q.write('notes.md', 'keep me');
  q.git('commit', '-am', 'other work');
  await assert.rejects(apply(opts, original.token), /主线已变化/);
  assert.equal(q.read('Source/B.cpp'), 'two');
  const order = await apply(opts, (await preview(opts)).token);
  const pending = await q.wait(order.ticket, 'ready');
  assert.ok(pending.manualOnly && pending.operation.ticket === ticket);
  assert.throws(() => q.store.action(ticket, 'reopen', { actor, text: '并发' }), /关联/);
  await assert.rejects(preview(opts), /待合入/);
  await q.op(pending, 'load');
  await q.op(await q.item(order.ticket), 'pass', { note: '验证反向结果' });
  q.validators.clear();
  q.center.pump();
  const passed = await q.item(order.ticket);
  assert.equal(passed.state, 'passed');
  assert.equal(q.read('Source/B.cpp'), 'two');
  await q.op(passed, 'publish');
  assert.equal(q.read('Source/B.cpp'), 'base\n');
  assert.equal(q.read('notes.md'), 'keep me');
  const rows = (await q.call('work/history')).items.filter(v => v.ticket === ticket);
  assert.ok(rows.every(v => !v.canUndo && v.canRedo && v.undoneBy === order.job));
  await assert.rejects(preview(opts), /已撤销/);
  await q.restart();
  await q.call('start');
  const restore = { ...opts, mode: 'redo', job: order.job };
  const redo = await apply(restore, (await preview(restore)).token);
  await q.approve(await q.wait(redo.ticket, 'ready'));
  assert.equal(q.read('Source/B.cpp'), 'two');
  assert.equal(q.read('notes.md'), 'keep me');
  await assert.rejects(preview(restore), /已恢复/);
  const single = { ...opts, mode: 'job', job: last.job };
  const cancel = await apply(single, (await preview(single)).token);
  const ready = await q.wait(cancel.ticket, 'ready');
  await q.op(ready, 'withdraw', { confirm: ready.tip });
  assert.equal(q.store.get(cancel.ticket).status, 'done');
  q.store.action(ticket, 'reopen', { actor, text: '继续第三轮' });
  assert.equal(q.center.snapshot(q.project).available.find(row => row.id === ticket).resumeFrom, last.job);
});

test('history text conflict creates an unassigned resolution ticket and requires separate review before merge', async t => {
  const q = await setup(t);
  const file = 'Source/B.cpp';
  const ticket = q.create('文本冲突');
  const first = await deliver(q, ticket, file, 'delivery\n');
  await cacheResult(q, first.job);
  q.write(file, 'delivery with follow-up\n');
  q.git('commit', '-am', 'later changes');
  const body = { ticket, mode: 'latest', actor };
  const preview = await q.call('work/history-preview', body);
  assert.deepEqual(preview.conflicts, [file]);
  assert.equal(preview.canResolve, true);
  const apply = { ...body, token: preview.token };
  await assert.rejects(q.call('work/history-apply', apply), /冲突/);
  const order = await q.call('work/history-apply', { ...apply, resolve: true });
  assert.equal(order.needsDispatch, true);
  assert.equal(q.store.get(order.ticket).status, 'open');
  assert.equal(q.turns.size, 0);
  assert.equal((await q.call('work/history')).items[0].pending, order.ticket);
  assert.throws(() => q.store.action(order.ticket, 'claim', { actor }), /控制中心/);
  await assert.rejects(q.call('work/history-preview', body), /待合入/);
  await q.dispatch(order.ticket, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(order.ticket);
  q.write(file, 'base with follow-up\n', turn.cwd);
  turn.send(review(file));
  const check = await q.wait(order.ticket, 'attention');
  assert.ok(check.operation.resolve);
  assert.equal(q.read(file), 'delivery with follow-up\n');
  await assert.rejects(q.op(check, 'load'), /当前阶段/);
  const diff = await q.call('work/diff', { job: check.job, path: file, resolution: true });
  assert.match(diff.diff, /base with follow-up/);
  await q.op(check, 'confirm-scope', { note: '保留后续修改' });
  await q.approve(await q.wait(order.ticket, 'ready'));
  assert.equal(q.read(file), 'base with follow-up\n');
  const redo = await q.call('work/history-preview', { ...body, mode: 'redo', job: check.job });
  assert.deepEqual(redo.conflicts, []);
  assert.equal(redo.tree, q.git('rev-parse', preview.head + '^{tree}'));
});

test('an external commit revives a legacy Git status block without manual retry', async t => {
  const q = await setup(t);
  const file = 'Source/B.cpp', id = q.create('恢复旧版阻塞');
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'delivery', turn.cwd);
  turn.send(review(file));
  const pending = await q.wait(id, 'ready');
  q.store.control((store, tx) => store.versions.edit(store.versions.get(pending.job), 'blocked',
    { reason: 'Git status 失败，请检查身份配置、文件权限和仓库状态' }, tx.now));
  q.write('notes.md', 'external');
  q.git('commit', '-am', 'external');
  const target = q.git('rev-parse', 'HEAD');
  q.validators.clear();
  await q.restart();
  await q.call('start');
  const done = await q.wait(id, 'merged');
  assert.equal(done.evidence.target, target);
  assert.equal(done.tip, pending.tip);
  assert.equal(q.read(file), 'delivery');
});

test('automatic verification rebuilds after an external main advance without reassigning the ticket', async t => {
  const q = await setup(t);
  const file = 'Source/B.cpp', id = q.create('主线前进');
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'delivery', turn.cwd);
  turn.send(review(file));
  const pending = await q.wait(id, 'ready');
  q.write('notes.md', 'external');
  q.git('commit', '-am', 'external');
  const target = q.git('rev-parse', 'HEAD');
  q.validators.clear();
  q.center.pump();
  const done = await q.wait(id, 'merged');
  assert.equal(done.tip, pending.tip);
  assert.equal(done.evidence.target, target);
  assert.notEqual(done.evidence.candidate, pending.plan.candidate);
  assert.equal(q.read('notes.md'), 'external');
  assert.equal(q.read(file), 'delivery');
});

test('a temporary index lock backs off, preserves evidence and publishes once after unlock', async t => {
  const q = await setup(t);
  const file = 'Source/B.cpp', id = q.create('短暂占用');
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'delivery', turn.cwd);
  turn.send(review(file));
  const pending = await q.wait(id, 'ready');
  q.write('.git/index.lock', 'producer');
  q.validators.clear();
  q.center.pump();
  let waiting;
  for (let i = 0; i < 600; i++) {
    waiting = await q.item(id);
    if (waiting?.reason?.includes('自动重试合入')) break;
    await sleep(100);
  }
  assert.match(waiting.reason, /自动重试合入/);
  assert.equal(q.read('.git/index.lock'), 'producer');
  assert.equal(q.git('rev-parse', 'HEAD'), pending.plan.target);
  unlinkSync(join(q.cwd, '.git/index.lock'));
  const done = await q.wait(id, 'merged');
  assert.deepEqual(done.evidence, waiting.evidence);
  assert.equal(q.store.get(id).events.filter(e => e.action === 'merge').length, 1);
});

test('persistent lock reaches the retry limit without modifying the main checkout', async t => {
  const q = await setup(t);
  const file = 'Source/B.cpp', id = q.create('持续占用');
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'delivery', turn.cwd);
  turn.send(review(file));
  const pending = await q.wait(id, 'ready');
  q.write('.git/index.lock', 'producer');
  q.validators.clear();
  for (const [index, seconds] of [5, 15, 45, 0].entries()) {
    q.center.pump();
    let row;
    for (let i = 0; i < 600; i++) {
      row = q.store.control(s => s.versions.get(pending.job));
      if (row.state === 'passed' && (row.retryAt || row.manualOnly)) break;
      await sleep(100);
    }
    assert.equal(row.gitAttempts, Math.min(index + 1, 3));
    if (seconds) {
      assert.equal(row.retryAt - row.updated, seconds * 1000);
      // Advance only this synthetic delivery's deadline.
      q.store.control((s, tx) => s.versions.edit(row, 'passed', { retryAt: tx.now - 1 }, tx.now));
    } else {
      assert.equal(row.manualOnly, true);
      assert.match(row.reason, /已自动重试 3 次/);
    }
  }
  assert.equal(q.read('.git/index.lock'), 'producer');
  assert.equal(q.git('rev-parse', 'HEAD'), pending.plan.target);
  assert.equal(q.read(file), 'base\n');
});

test('ordinary delivery checks a real checkout, merges without a click, then waits for producer acceptance', async t => {
  const q = await setup(t, { automatic: true });
  const id = q.create('自动合入'), file = 'Source/A.cpp';
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'new camera', turn.cwd);
  turn.send(review(file));
  const v = await q.wait(id, 'merged');
  assert.equal(v.evidence.method, 'checkout');
  assert.equal(v.awaitingAcceptance, true);
  assert.match(v.evidence.note, /未运行额外/);
  assert.equal(q.read(file, v.verifyPath), 'new camera');
  assert.equal(q.read(file), 'new camera');
  assert.equal(q.git('rev-parse', 'HEAD'), v.plan.candidate);
  assert.equal(q.git('status', '--porcelain'), '');
  const pending = q.store.get(id);
  assert.equal(pending.status, 'review');
  assert.equal(pending.pendingIntegration, false);
  assert.equal(pending.events.at(-1).action, 'merge');
  assert.equal(pending.events.some(e => e.action === 'accept'), false);
  assert.equal(q.center.snapshot(q.project).ueActive, 0);
  const done = q.store.action(id, 'accept', { actor, revision: pending.revision });
  assert.equal(done.status, 'done');
  assert.equal(done.events.at(-1).actor, actor);
  assert.equal((await q.list()).items[0].awaitingAcceptance, false);
  assert.equal(q.git('rev-parse', 'HEAD'), v.plan.candidate);
});

const pch = 'Intermediate/Build/Win64/SharedPCH.h.pch';
const moduleBase = 'Binaries/Win64/UnrealEditor-Gameplay';
const pdb = moduleBase + '.pdb';
function addUE(q) {
  q.write('Test.uproject', '{}');
  q.write('Source/Gameplay/Gameplay.Build.cs', 'rules');
  q.write('.gitignore', 'Saved/\nIntermediate/\nBinaries/\n');
  q.git('add', 'Test.uproject', 'Source/Gameplay/Gameplay.Build.cs', '.gitignore');
  q.git('commit', '-qm', 'UE fixture');
}

async function cacheResult(q, job) {
  for (let i = 0; i < 600; ++i) {
    const entry = (await q.list()).items.find(item => item.job === job);
    if (entry?.cacheCleanup?.finishedAt) return entry.cacheCleanup;
    await sleep(75);
  }
  assert.fail('no cache cleanup receipt for job ' + job);
}

test('accepted caches survive restart as pending, wait for another agent, then clean only the accepted worktree', async t => {
  const q = await setup(t, { automatic: true });
  addUE(q);
  function build(cwd) {
    q.write(moduleBase + '.dll', 'module', cwd);
    q.write(pdb, 'symbols', cwd);
  }
  const first = q.create('已合入'), other = q.create('工作中');
  const opt = { dynamic: false, paths: ['Intermediate', 'Binaries', 'Source/A.cpp'], ue: true };
  await q.dispatch(first, opt);
  const turn = await q.wait(first);
  q.write('Source/A.cpp', 'delivered', turn.cwd);
  q.write(pch, 'task cache', turn.cwd);
  build(turn.cwd);
  turn.send(review('Source/A.cpp'));
  const v = await q.wait(first, 'merged');
  assert.equal(v.cacheCleanup, undefined);
  assert.equal(q.read(pdb, turn.cwd), 'symbols');
  q.write(pch, 'verification cache', v.verifyPath);
  q.write(pch, 'main cache');
  build(v.verifyPath);
  build(q.cwd);
  await q.call('pause');
  const done = q.store.action(first, 'accept', { actor });
  assert.equal((await q.list()).items[0].cacheCleanup.state, 'pending');
  await q.restart();
  assert.equal(q.read(pch, turn.cwd), 'task cache');
  await q.dispatch(other, opt);
  await q.call('start');
  const active = await q.wait(other);
  q.write(pch, 'other cache', active.cwd);
  build(active.cwd);
  assert.equal(q.read(pch, turn.cwd), 'task cache');
  assert.equal(q.read(pdb, turn.cwd), 'symbols');
  assert.equal(q.center.workshop.cleaning, undefined);
  active.send(review());
  const next = await q.wait(other, 'empty');
  const saved = await cacheResult(q, v.job);
  assert.equal(saved.state, 'done', JSON.stringify(saved));
  assert.equal(saved.files, 2);
  assert.equal(saved.pdbFiles, 1);
  assert.match(saved.message, /其中 1 个 \.pdb/);
  assert.equal(saved.bytes, 17);
  assert.equal(existsSync(join(turn.cwd, pch)), false);
  assert.equal(existsSync(join(turn.cwd, pdb)), false);
  assert.equal(q.read(moduleBase + '.dll', turn.cwd), 'module');
  for (const dir of [active.cwd, v.verifyPath, q.cwd]) assert.equal(q.read(pdb, dir), 'symbols');
  assert.equal(q.read(pch, active.cwd), 'other cache');
  assert.equal(q.read(pch, v.verifyPath), 'verification cache');
  assert.equal(q.read(pch), 'main cache');
  assert.equal(q.read('Source/A.cpp', turn.cwd), 'delivered');
  assert.equal(q.store.get(first).revision, done.revision);
  assert.equal(q.center.snapshot(q.project).jobs.find(j => j.id === v.job).status, 'done');
  const log = q.center.events(v.job).events;
  assert.equal(log.filter(e => e.text.includes('已清理')).length, 1);
  assert.deepEqual(log.slice(-2).map(e => e.text), ['验收通过', saved.message]);
  q.store.action(first, 'reopen', { actor, text: '验收后调整' });
  assert.equal(q.center.snapshot(q.project).available.find(t => t.id === first).resumeFrom, v.job);
  await q.call('pause');
  q.store.action(other, 'accept', { actor });
  q.store.action(other, 'reopen', { actor, text: '立即重新打开' });
  await q.call('start');
  assert.equal((await cacheResult(q, next.job)).state, 'skipped');
  assert.equal(q.read(pch, active.cwd), 'other cache');
  assert.equal(q.read(pdb, active.cwd), 'symbols');
});

test('a temporary cache lock survives restart and retries automatically without changing acceptance', async t => {
  const q = await setup(t, { automatic: true });
  addUE(q);
  const id = q.create('等待缓存解锁');
  await q.dispatch(id, { dynamic: false, paths: ['Intermediate'], ue: true });
  const turn = await q.wait(id);
  q.write(pch, 'cache', turn.cwd);
  turn.send(review());
  const v = await q.wait(id, 'empty');
  await q.call('pause');
  const done = q.store.action(id, 'accept', { actor });
  const windows = process.platform === 'win32';
  const lock = windows ? join(turn.cwd, pch)
    : join(q.git('-C', turn.cwd, 'rev-parse', '--absolute-git-dir'), 'index.lock');
  const fd = openSync(lock, windows ? 'r' : 'wx');
  let pending;
  try {
    await q.call('start');
    for (let i = 0; i < 600; ++i) {
      pending = (await q.list()).items.find(item => item.job === v.job)?.cacheCleanup;
      if (pending?.retryAt || pending?.finishedAt) break;
      await sleep(75);
    }
    assert.equal(pending.state, 'pending', JSON.stringify(pending));
    assert.equal(pending.retries, 1);
    assert.match(pending.reason, windows ? /占用（Win32 32）.*SharedPCH/ : /Git 索引暂时被占用/);
    assert.equal(q.read(pch, turn.cwd), 'cache');
    await q.call('pause');
    await q.restart();
    q.store.control(store => {
      assert.deepEqual(store.versions.pendingCaches(pending.retryAt - 1), []);
      assert.equal(store.versions.pendingCaches(pending.retryAt)[0].job, v.job);
    });
  } finally {
    closeSync(fd);
    if (!windows) unlinkSync(lock);
  }
  await q.call('start');
  const saved = await cacheResult(q, v.job);
  assert.equal(saved.state, 'done', JSON.stringify(saved));
  assert.ok(saved.finishedAt >= pending.retryAt);
  assert.equal(saved.files, 1);
  assert.equal(saved.bytes, 5);
  assert.equal(saved.lastFailure.reason, pending.reason);
  assert.equal(saved.retryAt, undefined);
  assert.equal(saved.reason, undefined);
  assert.equal(existsSync(join(turn.cwd, pch)), false);
  assert.equal(q.store.get(id).revision, done.revision);
  assert.equal(q.store.get(id).status, 'done');
  assert.deepEqual(q.center.events(v.job).events.slice(-2).map(e => e.text), [pending.message, saved.message]);
});

test('two automatic deliveries wait for UE, respect pause, and recheck the second against the new main', async t => {
  const q = await setup(t, { automatic: true });
  const first = q.create('相机'), second = q.create('音量'), holder = q.create('占用 UE');
  const base = q.git('rev-parse', 'HEAD');
  const a = 'Source/A.cpp', b = 'Source/B.cpp';
  await q.dispatch(holder, { dynamic: false, paths: ['Content/L.umap'], ue: true });
  const occupied = await q.wait(holder);
  await q.dispatch(first, { dynamic: false, paths: [a], ue: false });
  await q.dispatch(second, { dynamic: false, paths: [b], ue: false });
  const camera = await q.wait(first), sound = await q.wait(second);
  q.write(a, 'camera', camera.cwd);
  q.write(b, 'volume', sound.cwd);
  camera.send(review(a));
  await q.wait(first, 'ready');
  sound.send(review(b));
  const prior = await q.wait(second, 'ready');
  assert.equal(prior.plan.target, base);
  assert.equal(q.store.get(first).pendingIntegration, true);
  await q.call('pause');
  occupied.send(review());
  await q.wait(holder, 'empty');
  q.center.pump();
  assert.equal(q.git('rev-parse', 'HEAD'), base);
  assert.equal((await q.item(first)).state, 'ready');
  assert.equal(q.store.get(holder).pendingIntegration, false);
  await q.call('start');
  const one = await q.wait(first, 'merged'), two = await q.wait(second, 'merged');
  assert.equal(one.evidence.target, base);
  assert.equal(two.evidence.target, one.merged);
  assert.notEqual(two.merged, prior.plan.candidate);
  assert.equal(q.git('rev-parse', 'HEAD'), two.merged);
  assert.equal(q.read(a), 'camera');
  assert.equal(q.read(b), 'volume');
  assert.equal(q.read(a, two.verifyPath), 'camera');
  for (const id of [first, second, holder]) {
    assert.equal(q.store.get(id).status, 'review');
    assert.equal(q.store.get(id).pendingIntegration, false);
  }
});

test('auto publish preserves human files and does not loop; a retry retains the original verification', async t => {
  const q = await setup(t, { automatic: true });
  const file = 'Content/L.umap', id = q.create('本地变更保护');
  await q.dispatch(id, { dynamic: false, paths: [file], ue: true });
  const turn = await q.wait(id);
  q.write(file, 'edited map', turn.cwd);
  q.write('notes.md', 'human notes');
  turn.send(review(file));
  const blocked = await q.wait(id, 'passed');
  assert.match(blocked.reason, /本地改动/);
  assert.equal(q.store.get(id).pendingIntegration, true);
  assert.throws(() => q.store.action(id, 'accept', { actor }), /尚未合入/);
  assert.equal(q.read(file), 'map');
  assert.equal(q.read('notes.md'), 'human notes');
  assert.equal((await q.list()).locks[0].ticket, id);
  q.center.pump();
  assert.equal((await q.item(id)).updated, blocked.updated);
  q.write('notes.md', '\uFEFF人工\r\n');
  await q.op(blocked, 'publish');
  assert.equal(q.read(file), 'edited map');
  assert.equal(q.store.get(id).status, 'review');
  assert.deepEqual((await q.list()).locks, []);
  q.store.action(id, 'reopen', { actor, text: '继续调整' });
  assert.equal(q.store.get(id).status, 'open');
  assert.equal(q.read(file), 'edited map');
  assert.equal(q.center.snapshot(q.project).available.find(t => t.id === id).resumeFrom, blocked.job);
});

test('a local commit through the board unblocks automatic integration and preserves the producer edit', async t => {
  const q = await setup(t, { automatic: true });
  const file = 'Source/A.cpp', id = q.create('保留人工提交');
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'camera', turn.cwd);
  q.write('notes.md', 'notes from the producer');
  turn.send(review(file));
  const blocked = await q.wait(id, 'passed');
  assert.match(blocked.reason, /本地改动/);
  const { head, branch, changes } = await q.call('work/scan', { force: true });
  assert.deepEqual(changes.map(f => f.path), ['notes.md']);
  const { commit } = await q.call('work/commit', { head, branch, message: '保留批注',
    files: changes.map(({ path, version }) => ({ path, version })) });
  const merged = await q.wait(id, 'merged');
  assert.equal(merged.evidence.target, commit);
  assert.notEqual(merged.merged, blocked.plan.candidate);
  assert.equal(q.read('notes.md'), 'notes from the producer');
  assert.equal(q.read(file), 'camera');
  assert.equal(q.git('status', '--porcelain'), '');
  assert.equal(q.store.get(id).status, 'review');
});

test('two real jobs on one file produce a linked conflict ticket, independent resolution and one approved publication', async t => {
  const q = await setup(t);
  const file = 'Source/A.cpp';
  const a = q.create('战斗'), b = q.create('移动');
  const params = { paths: [file], ue: false, dynamic: false };
  await q.dispatch(a, params);
  await q.dispatch(b, params);
  const aa = await q.wait(a), bb = await q.wait(b);
  assert.equal(aa.source, undefined);
  assert.notEqual(aa.cwd, bb.cwd);
  q.write(file, '任务 A\n', aa.cwd);
  q.write(file, '任务 B\n', bb.cwd);
  aa.send(review(file));
  const first = await q.wait(a, 'ready');
  bb.send(review(file));
  const uncombined = await q.wait(b, 'ready');
  assert.equal(uncombined.plan.target, first.plan.target);
  assert.throws(() => q.store.action(a, 'accept', { actor }), /合入/);
  await q.approve(first);
  assert.equal(q.read(file), '任务 A\n');
  const blocked = await q.wait(b, 'fixing');
  assert.equal(blocked.plan.target, first.plan.candidate);
  await assert.rejects(q.op(uncombined, 'load'), /版本/);
  const merge = blocked.repairTicket;
  const card = q.store.get(merge);
  assert.match(card.description, /战斗的原始描述/);
  assert.match(card.description, /移动的原始描述/);
  assert.match(card.description, /Source\/A.cpp/);
  assert.equal(card.status, 'open');
  assert.throws(() => q.store.action(merge, 'claim', { actor }), /工作区/);
  assert.throws(() => q.store.action(b, 'reopen', { actor, text: 'uncoordinated' }), /合并需求/);
  assert.equal(q.store.list({project:q.project}).length, 3);
  // Only the second delivery is still in flight. Its repair must reuse its
  // slot, even if the operator has since lowered the capacity to one.
  await q.call('limits', { limit: 1, ueLimit: 1 });
  assert.equal(q.center.snapshot(q.project).active, 1);
  await q.dispatch(merge, { ...params, paths: [file, 'Tests/Camera.test.cpp'] });
  const fixer = await q.wait(merge);
  assert.equal(q.center.snapshot(q.project).active, 1);
  assert.equal(fixer.grant.workspace.repair.incoming, blocked.tip);
  for (const id of [a,b]) {
    const snapshot = JSON.parse((await fixer.source.call({ ticket: id })).text);
    assert.equal(snapshot.delivery.description, q.store.get(id).description);
    assert.match(snapshot.delivery.result, /已实现/);
    assert.equal(snapshot.delivery.verification, '单项通过');
    assert.equal(snapshot.tip, id === a ? first.tip : blocked.tip);
  }
  await assert.rejects(fixer.source.call({ ticket: merge }), /不属于/);
  assert.match(q.read(file, fixer.cwd), /<<<<<<<[\s\S]*任务 A[\s\S]*任务 B/);
  q.write(file, '保留任务 A 和任务 B\n', fixer.cwd);
  q.write('Tests/Camera.test.cpp', 'test both behaviors\n', fixer.cwd);
  fixer.send(review(file, 'Tests/Camera.test.cpp'));
  const attention = await q.wait(merge, 'attention');
  assert.equal(q.center.snapshot(q.project).active, 1);
  assert.deepEqual(attention.plan.resolution.tests, ['Tests/Camera.test.cpp']);
  assert.deepEqual(attention.plan.resolution.extra, ['Tests/Camera.test.cpp']);
  await assert.rejects(q.op(attention, 'load'), /阶段/);
  const diff = await q.call('work/diff', { job: attention.job, path: file, resolution: true });
  assert.match(diff.diff, /-<<<<<<<.*\n/);
  await q.op(attention, 'confirm-scope', { note: '已检查新增测试，同时覆盖双方功能' });
  await q.approve(await q.wait(merge, 'ready'));
  assert.equal(q.center.snapshot(q.project).active, 0);
  assert.equal(q.read(file), '保留任务 A 和任务 B\n');
  const resolved = (await q.list()).items.find(v => v.ticket === b);
  assert.deepEqual(resolved.plan.conflicts, []);
  assert.equal(resolved.plan.candidate, q.git('rev-parse', 'HEAD'));
  const mainDiff = await q.call('work/diff', { job: resolved.job, path: file });
  assert.match(mainDiff.diff, /保留任务 A 和任务 B/);
  assert.doesNotMatch(mainDiff.diff, /<<<<<<</);
  for (const id of [a,b,merge]) {
    assert.equal(q.store.get(id).status, 'review');
    assert.equal(q.store.action(id, 'accept', { actor }).status, 'done');
  }
  assert.equal(q.git('status', '--porcelain'), '');
});

test('a locked Windows asset blocks the whole checkout; retry keeps approval and releases locks', {
  skip: process.platform !== 'win32',
}, async t => {
  const q = await setup(t);
  const sound = 'Content/Audio/湖岸 & 风声.uasset', added = 'Content/Audio/新音效.uasset', code = 'Source/A.cpp';
  q.write(sound, Buffer.from([0, 1, 2]));
  q.git('add', '--', sound);
  q.git('commit', '-qm', 'original audio');
  const ticket = q.create('替换音效');
  await q.dispatch(ticket, { dynamic: false, paths: [sound, added, code], ue: true });
  const turn = await q.wait(ticket);
  q.write(sound, Buffer.from([0, 3, 4]), turn.cwd);
  q.write(added, 'another sound', turn.cwd);
  q.write(code, 'audio change\n', turn.cwd);
  turn.send(review(sound, added, code));
  await q.op(await q.wait(ticket, 'ready'), 'load');
  await q.op(await q.item(ticket), 'pass', { note: '已试听' });
  const approved = await q.item(ticket);

  // Allow ordinary reads and writes; only replacement is denied, as with a loaded UE package.
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const holder = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; $f = [IO.File]::Open($env:QB_TEST_FILE, "Open", "Read", "ReadWrite");' +
    'try { [Console]::WriteLine("held"); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }'],
  { cwd: q.dir, env: { ...process.env, QB_TEST_FILE: join(q.cwd, sound) }, windowsHide: true });
  const exited = once(holder, 'exit');
  try {
    const [signal] = await Promise.race([once(holder.stdout, 'data'), exited]);
    assert.match(String(signal), /held/);
    await assert.rejects(q.op(approved, 'publish'), /无法替换.*湖岸.*本次未写入.*UE/);
    assert.equal(q.git('rev-parse', 'HEAD'), approved.plan.target);
    assert.equal(q.git('status', '--porcelain'), '');
    assert.equal((await q.call('work/scan', { force: true })).total, 0);
    assert.equal(q.store.get(ticket).status, 'review');
    assert.equal((await q.list()).locks.filter(lock => lock.ticket === ticket).length, 2);
  } finally {
    holder.stdin.end('\n');
    await exited;
  }
  const retry = await q.item(ticket);
  assert.equal(retry.state, 'passed');
  assert.deepEqual(retry.evidence, approved.evidence);
  assert.equal((await q.op(retry, 'publish')).commit, approved.plan.candidate);
  assert.equal(q.git('status', '--porcelain'), '');
  assert.equal(q.read(added), 'another sound');
  assert.equal(q.store.get(ticket).status, 'review');
  assert.equal(q.store.action(ticket, 'accept', { actor }).status, 'done');
  assert.equal((await q.list()).locks.length, 0);
});

test('asset survives UE release, reader resumes in same directory, rework keeps branch, approval refuses drift', async t => {
  const q = await setup(t);
  addUE(q);
  const map = 'Content/L.umap';
  const preview = 'Saved/QA/林间.webp';
  const bytes = readFileSync(new URL('../sample/island.webp', import.meta.url));
  const a = q.create('地图 A'), b = q.create('地图 B');
  await q.dispatch(a);
  const start = await q.wait(a);
  start.send(claim([map, 'Saved/QA', 'Intermediate']));
  const edit = await q.wait(a);
  assert.equal(start.id, edit.id);
  assert.equal(start.cwd, edit.cwd);
  assert.equal(edit.grant.ue, true);
  q.write(map, 'A map', edit.cwd);
  q.write(preview, bytes, edit.cwd);
  q.write(pch, 'keep before acceptance', edit.cwd);
  edit.send(claim(['Source/B.cpp']));
  const end = await q.wait(a);
  assert.equal(end.grant.ue, false);
  await q.dispatch(b, { dynamic: false, paths: [map], ue: true });
  const queued = () => q.center.snapshot(q.project).jobs.find(j => j.ticket === b);
  assert.match(queued().reason, /资产/);
  end.send({ ...review(map), images: [preview] });
  const v = await q.wait(a, 'ready');
  const submitted = q.store.get(a).events.find(e => e.action === 'submit');
  assert.equal(submitted.images[0].name, '林间.webp');
  assert.ok(bytes.equals(q.store.image(submitted.images[0].id).data));
  assert.deepEqual(v.files, [map]);
  assert.equal(queued().status, 'queued');
  assert.equal((await q.list()).locks[0].ticket, a);
  await assert.rejects(q.call('work/save', { path: 'notes.md', version: 'bad', text: 'unsafe' }));
  q.store.action(a, 'reopen', { actor, text: '请修正' });
  await q.dispatch(a, { dynamic: false, paths: [map], ue: true, resumeFrom: v.job });
  const second = await q.wait(a);
  assert.equal(second.id, start.id);
  assert.equal(second.cwd, start.cwd);
  assert.equal(q.read(map, second.cwd), 'A map');
  q.write(map, 'A map v2', second.cwd);
  second.send(review(map));
  const redo = await q.wait(a, 'ready');
  assert.deepEqual(q.store.get(a).events.filter(e => e.action === 'submit').map(e => e.images.length), [1, 0]);
  await q.op(redo, 'load');
  const test = await q.item(a);
  assert.equal(q.center.snapshot(q.project).ueActive, 1);
  await q.op(test, 'pass', { note: '地图就绪' });
  const verified = await q.item(a);
  q.write('notes.md', '人工提交');
  q.git('commit', '-am', 'human');
  await assert.rejects(q.op(verified, 'publish'), /主线已变化/);
  assert.equal(q.read(map), 'map');
  await q.op(await q.item(a), 'retry');
  const next = await q.wait(a, 'ready');
  assert.notEqual(next.plan.candidate, verified.plan.candidate);
  await q.approve(next);
  const turnB = await q.wait(b);
  assert.equal(q.read(map, turnB.cwd), 'A map v2');
  assert.equal(q.read(pch, edit.cwd), 'keep before acceptance');
  q.store.action(a, 'accept', { actor });
  turnB.send(review());
  const result = await cacheResult(q, next.job);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(existsSync(join(edit.cwd, pch)), false);
  assert.ok(bytes.equals(readFileSync(join(edit.cwd, preview))));
  assert.ok(bytes.equals(q.store.image(submitted.images[0].id).data));
  assert.equal(q.read('notes.md'), '人工提交');
});

test('an incompatible green merge creates just one repair and withdrawal keeps the human working copy', async t => {
  const q = await setup(t);
  const id = q.create('组合回归');
  await q.dispatch(id, { dynamic: false, paths: ['Source'], ue: false });
  const turn = await q.wait(id);
  q.write('Source/B.cpp', 'new behavior', turn.cwd);
  q.write('Source/A.cpp', 'new api');
  q.git('commit', '-am', 'human changes contract');
  turn.send(review('Source/B.cpp'));
  const v = await q.wait(id, 'ready');
  await q.op(v, 'load');
  const testing = await q.item(id);
  await q.op(testing, 'fail', { note: '组合调用失败' });
  const conflict = await q.item(id);
  assert.equal(conflict.state, 'fixing');
  assert.match(q.store.get(conflict.repairTicket).description, /组合调用失败/);
  await assert.rejects(q.op(testing, 'fail', { note: 'double post' }));
  assert.equal(q.store.list({project:q.project}).length, 2);
  await assert.rejects(q.call('settings', { ...q.save, isolated: false }));
  await q.op(conflict, 'withdraw', { confirm: conflict.tip });
  assert.equal(q.store.get(id).status, 'open');
  assert.equal(q.store.get(conflict.repairTicket).status, 'done');
  assert.equal(q.read('Source/A.cpp'), 'new api');
  assert.equal(q.read('Source/B.cpp'), 'base\n');
});

test('an agent waiting on a retained UE asset cannot deadlock its owner and gets the new version', async t => {
  const q = await setup(t);
  const file = 'Content/L.umap';
  const a = q.create('先改山门'), b = q.create('后调光照');
  await q.dispatch(a, { dynamic: false, paths: [file], ue: false });
  const artist = await q.wait(a);
  assert.equal(artist.grant.ue, true);
  q.write(file, 'new map', artist.cwd);
  await q.dispatch(b);
  const lighting = await q.wait(b);
  const oldBase = lighting.grant.workspace.base;
  lighting.send(claim([file]));
  const waitFor = () => q.center.snapshot(q.project).jobs.find(j => j.ticket === b);
  for (let i = 0; i < 300 && !waitFor()?.request; i++) await sleep(60);
  assert.match(waitFor().reason, /资产/);
  artist.send(review(file));
  const delivery = await q.wait(a, 'ready');
  await q.approve(delivery);
  const updated = await q.wait(b);
  assert.equal(updated.grant.workspace.refreshedFrom, oldBase);
  assert.equal(updated.grant.workspace.base, delivery.tip);
  assert.equal(updated.id, lighting.id);
  assert.equal(updated.cwd, lighting.cwd);
  assert.equal(q.read(file, updated.cwd), 'new map');
  q.write(file, 'new map with lighting', updated.cwd);
  updated.send(review(file));
  await q.approve(await q.wait(b, 'ready'));
  assert.equal(q.read(file), 'new map with lighting');
  assert.deepEqual((await q.list()).locks, []);
});

test('an updated map fast-forwards the same session and preserves work from earlier grants', async t => {
  const q = await setup(t, { automatic: true });
  const id = q.create('装配水面');
  const map = 'Content/L.umap', script = 'Tools/Water.py', source = 'Source/A.cpp';
  await q.dispatch(id);
  const first = await q.wait(id);
  first.send(claim([script, source]));
  const prep = await q.wait(id);
  q.write(script, 'new script', prep.cwd);
  q.write(source, 'local edit', prep.cwd);
  q.write(map, 'latest trees');
  q.git('add', map);
  q.git('commit', '-qm', 'trees');
  const latest = q.git('rev-parse', 'HEAD');
  prep.send(claim([map]));
  const turn = await q.wait(id);
  assert.equal(turn.cwd, prep.cwd);
  assert.equal(turn.id, prep.id);
  assert.equal(turn.grant.workspace.refreshedFrom, first.grant.workspace.base);
  assert.equal(turn.grant.workspace.base, latest);
  assert.equal(turn.grant.ue, true);
  assert.equal(q.read(map, turn.cwd), 'latest trees');
  assert.equal(q.read(script, turn.cwd), 'new script');
  assert.equal(q.read(source, turn.cwd), 'local edit');
  q.write(map, 'latest trees and water', turn.cwd);
  turn.send(review(map, source, script));
  await q.wait(id, 'merged');
  assert.equal(q.read(map), 'latest trees and water');
  assert.equal(q.read(script), 'new script');
  assert.equal(q.read(source), 'local edit');
  assert.deepEqual((await q.list()).locks, []);
});

test('workspace sync merges separate edits in the same file before granting the updated map', async t => {
  const q = await setup(t);
  addUE(q);
  const id = q.create('水面脚本与新地图');
  const source = 'Source/A.cpp', map = 'Content/L.umap';
  const original = q.read(source);
  await q.dispatch(id);
  const first = await q.wait(id);
  first.send(claim([source]));
  const edit = await q.wait(id);
  q.write(source, original.replace('one', 'local draft'), edit.cwd);
  q.write(source, original.replace('five', 'main change'));
  q.write(map, 'new landscape');
  q.git('commit', '-qam', 'landscape and shared source');
  const head = q.git('rev-parse', 'HEAD');
  edit.send(claim([map]));
  const updated = await q.wait(id);
  const { grant, cwd } = updated;
  assert.equal(updated.id, first.id);
  assert.equal(cwd, first.cwd);
  assert.equal(grant.workspace.refreshedFrom, first.grant.workspace.base);
  assert.equal(grant.workspace.base, head);
  assert.equal(q.git('-C', cwd, 'rev-parse', 'HEAD'), head);
  assert.equal(q.git('-C', cwd, 'diff', '--cached', '--name-only'), '');
  assert.equal(grant.phase, edit.grant.phase + 1);
  assert.equal(grant.ue, true);
  assert.ok(grant.mcpPort);
  assert.deepEqual(grant.paths, [map]);
  assert.deepEqual(grant.git.pending, [source]);
  assert.deepEqual(retained(q, id), [map]);
  const merged = original.replace('one', 'local draft').replace('five', 'main change');
  assert.equal(q.read(map, cwd), 'new landscape');
  assert.equal(q.read(source, cwd), merged);
  assert.equal(q.read(source), original.replace('five', 'main change'));
  const { job } = await q.item(id);
  const recorded = q.store.control(s => s.gitState(job));
  assert.equal(recorded.base.head, head);
  assert.equal(recorded.phase, grant.phase);
  assert.deepEqual(recorded.pending.map(([name]) => name), [source]);
  q.write(map, 'new landscape with water', cwd);
  updated.send(review(map, source));
  await q.approve(await q.wait(id, 'ready'));
  assert.equal(q.read(source), merged);
  assert.equal(q.read(map), 'new landscape with water');
  assert.deepEqual(retained(q, id), []);
});

test('workspace sync conflict keeps prior work and the slot, releases the new map and resumes after a main fix', async t => {
  const q = await setup(t);
  addUE(q);
  const id = q.create('复查水面冲突');
  const source = 'Source/A.cpp', map = 'Content/L.umap', owned = 'Content/Water.uasset';
  const original = q.read(source);
  const local = original.replace('one', 'local draft');
  q.write(owned, 'material\0base');
  q.git('add', owned);
  q.git('commit', '-qm', 'material');
  await q.dispatch(id);
  const first = await q.wait(id);
  first.send(claim([source, owned]));
  const edit = await q.wait(id);
  q.write(source, local, edit.cwd);
  q.write(owned, 'material\0edited', edit.cwd);
  q.write(source, original.replace('one', 'conflicting edit'));
  q.write(map, 'new landscape');
  q.git('commit', '-qam', 'main edit conflicts with draft');
  edit.send(claim([map]));
  const held = await expectHeld(q, id, /冲突.*A\.cpp/);
  assert.equal(held.canSync, true);
  assert.equal(held.ue, false);
  assert.ok(!held.mcpPort);
  assert.deepEqual(held.paths, []);
  const snapshot = q.center.snapshot(q.project);
  assert.equal(snapshot.ueActive, 0);
  assert.equal(snapshot.active, 1);
  assert.deepEqual(snapshot.agentSlots.map(s => [s.job, s.stage]), [[held.id, 'held']]);
  assert.equal(q.store.control(s => s.job(held.id).session), first.id);
  assert.equal(q.git('-C', edit.cwd, 'rev-parse', 'HEAD'), first.grant.workspace.base);
  assert.equal(q.read(map, edit.cwd), 'map');
  assert.equal(q.read(source, edit.cwd), local);
  assert.equal(q.read(owned, edit.cwd), 'material\0edited');
  assert.deepEqual(retained(q, id), [owned]);
  const sync = updatedAt => q.call('jobs/' + held.id + '/sync-resume', { updatedAt, text: '核对最新基线' });
  await assert.rejects(sync(held.updatedAt - 1), { status: 409 });
  assert.equal(q.store.control(s => s.job(held.id).status), 'held');

  // A real second agent must be able to claim the unused map while the
  // original worktree and its changed material are still on hold.
  const other = q.create('检查地图');
  await q.dispatch(other, { dynamic: false, paths: [map], ue: true });
  const visitor = await q.wait(other);
  assert.equal(q.read(map, visitor.cwd), 'new landscape');
  assert.deepEqual(retained(q, other), [map]);
  assert.deepEqual(retained(q, id), [owned]);
  visitor.send(review());
  await q.wait(other, 'empty');

  q.write(source, original.replace('five', 'main fix'));
  q.git('commit', '-qam', 'resolve overlap on main');
  const head = q.git('rev-parse', 'HEAD');
  // A reservation without a matching grant receipt cannot be dropped
  // just because a manual sync succeeded.
  const earlier = 'Content/Unverified.uasset';
  q.store.control((s, tx) => s.versions.reserve({
    project: q.project, ticket: id, isolated: true, paths: [earlier],
  }, tx.now));
  await sync(held.updatedAt);
  const resumed = await q.wait(id);
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.cwd, edit.cwd);
  assert.equal(resumed.grant.workspace.base, head);
  assert.equal(resumed.grant.workspace.refreshedFrom, first.grant.workspace.base);
  assert.equal(resumed.grant.readOnly, true);
  assert.equal(resumed.grant.ue, false);
  assert.deepEqual(resumed.grant.paths, []);
  assert.deepEqual(resumed.grant.git.pending.sort(), [owned, source]);
  assert.equal(q.read(map, resumed.cwd), 'new landscape');
  assert.equal(q.read(source, resumed.cwd), local.replace('five', 'main fix'));
  assert.equal(q.read(owned, resumed.cwd), 'material\0edited');
  assert.deepEqual(retained(q, id), [earlier, owned]);
  resumed.send(review(source, owned));
  await q.approve(await q.wait(id, 'ready'));
  assert.equal(q.read(source), local.replace('five', 'main fix'));
  assert.equal(q.read(owned), 'material\0edited');
  assert.deepEqual(retained(q, id), []);
  assert.equal(q.center.snapshot(q.project).active, 0);
});

test('restart preserves the UE lane, rejects stale verification and reuses a clean checkout only', async t => {
  const q = await setup(t);
  const file = 'Source/A.cpp';
  const id = q.create('重启后验证');
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'fresh', turn.cwd);
  turn.send(review(file));
  await q.op(await q.wait(id, 'ready'), 'load');
  const first = await q.item(id);
  await q.restart();
  assert.equal(q.center.paused, true);
  assert.equal(q.center.snapshot(q.project).ueActive, 1);
  const interrupted = await q.item(id);
  assert.equal(interrupted.interrupted, true);
  await assert.rejects(q.op(first, 'pass', { note: 'outdated' }), /版本/);
  await assert.rejects(q.op(interrupted, 'pass', { note: 'unknown' }), /释放/);
  await q.op(interrupted, 'release', { confirm: interrupted.plan.candidate });
  assert.equal(q.center.snapshot(q.project).ueActive, 0);
  await q.op(await q.item(id), 'load');
  const restored = await q.item(id);
  assert.equal(restored.verifyPath, first.verifyPath);
  q.write(file, 'stray write', restored.verifyPath);
  await assert.rejects(q.op(restored, 'pass', { note: 'dirty' }), /验证目录/);
  assert.equal((await q.item(id)).state, 'testing');
  q.write(file, 'fresh', restored.verifyPath);
  await q.op(await q.item(id), 'pass', { note: 'verified' });
  const ok = await q.item(id);
  await assert.rejects(q.op(ok, 'publish', { candidate: first.plan.target }), /候选/);
  await q.op(ok, 'publish');
  assert.equal(q.read(file), 'fresh');
  // Reopening after publication keeps the optional conversation but creates
  // a new branch at the latest formal commit, unlike a pre-merge return.
  q.store.action(id, 'reopen', { actor, text: '下一轮' });
  q.write('Source/B.cpp', 'new main');
  q.git('commit', '-am', 'new main');
  await q.dispatch(id, { dynamic: false, ue: false, paths: [file], resumeFrom: first.job });
  await q.call('start');
  const again = await q.wait(id);
  assert.equal(again.id, turn.id);
  assert.notEqual(again.cwd, turn.cwd);
  assert.equal(q.read('Source/B.cpp', again.cwd), 'new main');
  again.send(review());
  await q.wait(id, 'empty');
  assert.equal((await q.list()).items.find(item => item.job === first.job).awaitingAcceptance, false);
});

test('auto verification separates infrastructure trouble from a regression and never approves itself', async t => {
  const q = await setup(t);
  const file = 'Source/B.cpp';
  const id = q.create('验证自动化');
  const config = code => q.validators.set(key(q.cwd), { program: process.execPath, auto: true, args: [
    '-e', "console.log(process.env.QB_CANDIDATE);process.exitCode=" + code,
  ] });
  config(3);
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'candidate', turn.cwd);
  turn.send(review(file));
  const fail = await q.wait(id, 'testing');
  assert.match(fail.reason, /退出码 3/);
  assert.equal(q.store.list({ project: q.project }).length, 1);
  await q.op(fail, 'release', { confirm: fail.plan.candidate });
  assert.equal((await q.item(id)).state, 'ready');
  config(42);
  await q.op(await q.item(id), 'retry');
  const fixing = await q.wait(id, 'fixing');
  const repair = q.store.get(fixing.repairTicket);
  assert.match(repair.description, /退出码 42/);
  assert.equal(repair.status, 'open');
  assert.equal(q.read(file), 'base\n');
  await q.op(fixing, 'withdraw', { confirm: fixing.tip });
  config(0);
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const fresh = await q.wait(id);
  q.write(file, 'fixed', fresh.cwd);
  fresh.send(review(file));
  const published = await q.wait(id, 'merged');
  assert.equal(published.evidence.actor, '本机验证程序');
  assert.ok(published.evidence.note.includes(published.plan.candidate));
  assert.equal(q.store.get(id).status, 'review');
  assert.equal(q.read(file), 'fixed');
});

function useMainBuilder(q, code) {
  q.center.workshop.builders.set(key(q.cwd), {
    program: process.execPath,
    args: ['-e', [
      "const fs = require('node:fs');",
      "const head = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();",
      "const source = fs.readFileSync('Source/A.cpp', 'utf8');",
      "const record = { head, source, cwd: process.cwd(), project: process.env.QB_PROJECT_DIR, candidate: process.env.QB_CANDIDATE };",
      "fs.mkdirSync('Saved', { recursive: true });",
      "fs.appendFileSync('Saved/main-build.jsonl', JSON.stringify(record) + '\\n');",
      "process.exitCode = " + code,
    ].join('\n')],
  });
}

for (const code of [0, 42]) {
  test('UE main build runs once after fast-forward and preserves the merge on exit ' + code, async t => {
    const q = await setup(t, { automatic: true });
    addUE(q);
    useMainBuilder(q, code);
    const id = q.create('主工程编译'), file = 'Source/A.cpp';
    await q.dispatch(id, { dynamic: false, paths: [file], ue: true });
    const turn = await q.wait(id);
    q.write(file, 'new title', turn.cwd);
    turn.send(review(file));
    const v = await q.wait(id, 'merged');
    q.center.pump();
    const after = (await q.list()).items.find(item => item.job === v.job);
    assert.equal(after.state, 'merged');
    assert.equal(after.mainBuild.state, code === 0 ? 'succeeded' : 'failed');
    assert.equal(after.mainBuild.code, code);
    assert.equal(q.git('rev-parse', 'HEAD'), v.plan.candidate);
    const output = 'Saved/main-build.jsonl';
    const runs = q.read(output).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(runs, [{ head: v.plan.candidate, source: 'new title', cwd: q.cwd,
      project: q.cwd, candidate: v.plan.candidate }]);
    for (const dir of [turn.cwd, v.verifyPath]) assert.equal(existsSync(join(dir, output)), false);
    assert.equal(q.git('status', '--porcelain'), '');
    assert.equal(q.store.get(id).status, 'review');
    assert.equal(q.store.get(id).events.filter(event => event.action === 'merge').length, 1);
    // Unlike validator exit 42, a failed post-merge build cannot create a repair or re-publish.
    assert.equal(q.store.list({ project: q.project }).length, 1);
    assert.equal(q.center.snapshot(q.project).ueActive, 0);
  });
}

test('uncommitted producer docs survive branch sync, automatic publication and main build until manual commit', async t => {
  const q = await setup(t, { automatic: true });
  addUE(q);
  useMainBuilder(q, 0);
  const id = q.create('更新程序'), file = 'Source/A.cpp', draft = 'docs/Design.md';
  await q.dispatch(id);
  const initial = await q.wait(id);
  q.write(file, 'new base');
  q.git('commit', '-qam', 'another change');
  const base = q.git('rev-parse', 'HEAD');
  q.write(draft, 'producer notes');
  initial.send(claim([file]));
  const turn = await q.wait(id);
  assert.equal(q.read(file, turn.cwd), 'new base');
  assert.equal(existsSync(join(turn.cwd, draft)), false);
  q.write(file, 'new title', turn.cwd);
  turn.send(review(file));
  const merged = await q.wait(id, 'merged');
  assert.equal(merged.evidence.target, base);
  assert.equal(merged.mainBuild.state, 'succeeded');
  assert.equal(q.read(draft), 'producer notes');
  assert.equal(q.git('ls-files', '--', draft), '');
  const { head, branch, changes } = await q.call('work/scan', { force: true });
  assert.equal(head, merged.merged);
  assert.deepEqual(changes.map(c => c.path), [draft]);
  const { commit } = await q.call('work/commit', { head, branch, message: '提交讨论稿',
    files: changes.map(({ path, version }) => ({ path, version })) });
  assert.equal(q.git('rev-parse', commit + '^'), head);
  assert.equal(q.git('show', 'HEAD:' + draft), 'producer notes');
  assert.equal(q.git('status', '--porcelain'), '');
});

test('UE main build skips a delivery with only a map and documentation', async t => {
  const q = await setup(t, { automatic: true });
  addUE(q);
  useMainBuilder(q, 0);
  const id = q.create('地图及说明'), paths = ['Content/L.umap', 'notes.md'];
  await q.dispatch(id, { dynamic: false, paths, ue: true });
  const turn = await q.wait(id);
  for (const path of paths) q.write(path, 'changed', turn.cwd);
  turn.send(review(...paths));
  const v = await q.wait(id, 'merged');
  for (const path of paths) assert.equal(q.read(path), 'changed');
  for (const dir of [q.cwd, turn.cwd, v.verifyPath])
    assert.equal(existsSync(join(dir, 'Saved/main-build.jsonl')), false);
});

const art = 'Art/Display';
const model = [art + '/Scene.blend', art + '/Scene.glb'];
const retained = (q, ticket) => q.store.control(s => s.versions.locks(q.project)
  .filter(lock => lock.ticket === ticket).map(lock => lock.path).sort());

async function editModel(t, dynamic = false) {
  const q = await setup(t);
  const id = q.create('离线制作模型');
  for (const path of model) q.write(path, 'base\0' + path);
  q.git('add', '--', ...model);
  q.git('commit', '-qm', 'reference model');
  await q.dispatch(id, dynamic ? {} : { dynamic: false, paths: [art], ue: false });
  if (dynamic) (await q.wait(id)).send(claim([art]));
  const turn = await q.wait(id);
  assert.equal(turn.grant.ue, false);
  assert.deepEqual(retained(q, id), []);
  for (const path of model) q.write(path, 'offline\0' + path, turn.cwd);
  return { q, id, turn };
}

async function expectHeld(q, id, reason) {
  const job = () => q.center.snapshot(q.project).jobs.find(j => j.ticket === id);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && ['starting', 'running'].includes(job().status) && !q.turns.has(id)) await sleep(50);
  const current = job();
  assert.equal(current.status, 'held', current.reason);
  assert.match(current.reason, reason);
  return current;
}

test('directory assets get exact locks before switching to UE and retain them until integration', async t => {
  const { q, id, turn } = await editModel(t, true);
  const map = 'Content/L.umap';
  q.write('notes.md', 'unrelated');
  q.git('commit', '-am', 'unrelated update');
  turn.send(claim([map]));
  const editor = await q.wait(id);
  assert.equal(editor.id, turn.id);
  assert.equal(editor.cwd, turn.cwd);
  assert.equal(editor.grant.ue, true);
  assert.deepEqual(editor.grant.paths, [map]);
  assert.deepEqual(retained(q, id), [...model, map]);
  for (const path of model) assert.equal(q.read(path, editor.cwd), 'offline\0' + path);
  editor.send(review(...model));
  await q.wait(id, 'ready');
  await q.restart();
  assert.deepEqual(retained(q, id), model);
  await q.approve(await q.item(id));
  assert.deepEqual(retained(q, id), []);
  for (const path of model) assert.equal(q.read(path), 'offline\0' + path);
  assert.equal(q.read('notes.md'), 'unrelated');
});

test('directory assets are locked before an interrupted session resumes and on direct submission', async t => {
  const { q, id, turn } = await editModel(t, true);
  turn.send({ status: 'blocked', result: '制作中断', verification: '未进入编辑器' });
  const held = await expectHeld(q, id, /制作中断/);
  assert.deepEqual(retained(q, id), []);
  q.write(model[1], 'unsaved main');
  await q.call('jobs/' + held.id + '/resume');
  await expectHeld(q, id, /正式工程|主线/);
  assert.deepEqual(retained(q, id), []);
  assert.equal(q.read(model[1]), 'unsaved main');
  q.write(model[1], 'base\0' + model[1]);
  await q.call('jobs/' + held.id + '/resume');
  const resumed = await q.wait(id);
  assert.equal(resumed.id, turn.id);
  assert.equal(resumed.cwd, turn.cwd);
  assert.equal(resumed.grant.ue, false);
  assert.deepEqual(retained(q, id), model);
  const extra = art + '/Texture.png';
  q.write(extra, 'new texture', resumed.cwd);
  resumed.send(review(...model, extra));
  await q.wait(id, 'ready');
  assert.deepEqual(retained(q, id), [...model, extra]);
  for (const path of model) assert.equal(q.read(path), 'base\0' + path);
});

test('directory assets recheck an already retained file on a second resume', async t => {
  const { q, id, turn } = await editModel(t, true);
  await q.call('limits', { limit: 1, ueLimit: 1 });
  const stop = { status: 'blocked', result: '需人工确认', verification: '已保留现场' };
  turn.send(stop);
  const held = await expectHeld(q, id, /需人工确认/);
  await q.call('jobs/' + held.id + '/resume');
  const resumed = await q.wait(id);
  assert.deepEqual(retained(q, id), model);
  resumed.send(stop);
  await expectHeld(q, id, /需人工确认/);
  const follower = await queueFollower(q);
  assert.equal(q.center.snapshot(q.project).agentSlots[0].stage, 'held');
  q.write(model[0], 'new producer work');
  await q.call('jobs/' + held.id + '/resume');
  await expectHeld(q, id, /正式工程/);
  assert.deepEqual(retained(q, id), model);
  assert.equal(q.read(model[0], turn.cwd), 'offline\0' + model[0]);
  assert.equal(q.read(model[0]), 'new producer work');
  follower.waiting();
  await q.call('jobs/' + held.id + '/handoff');
  assert.equal(q.center.snapshot(q.project).active, 0);
  assert.deepEqual(retained(q, id), []);
});

test('directory assets preserve an ignored name collision in the main checkout', async t => {
  const { q, id, turn } = await editModel(t);
  const texture = art + '/Local.png';
  q.write('.gitignore', 'Saved/\n' + texture + '\n');
  q.write(texture, 'ignored producer file');
  q.write(texture, 'agent file', turn.cwd);
  turn.send(review(...model, texture));
  await expectHeld(q, id, /同名文件/);
  assert.deepEqual(retained(q, id), []);
  assert.equal(q.read(texture), 'ignored producer file');
  assert.equal(q.read(texture, turn.cwd), 'agent file');
  assert.equal(q.git('-C', turn.cwd, 'rev-parse', 'HEAD'), turn.grant.workspace.base);
});

test('overlapping directory waits for asset discovery and publication before creating the next checkout', async t => {
  const { q, id, turn } = await editModel(t);
  const other = q.create('并行制作');
  await q.dispatch(other, { dynamic: false, paths: ['Art'], ue: false });
  const queued = () => q.center.snapshot(q.project).jobs.find(j => j.ticket === other);
  assert.equal(queued().status, 'queued');
  assert.deepEqual(queued().waitingFor, [id]);
  turn.send(review(...model));
  const ready = await q.wait(id, 'ready');
  assert.deepEqual(queued().waitingFor, [id]);
  await q.approve(ready);
  const next = await q.wait(other);
  assert.equal(q.read(model[0], next.cwd), 'offline\0' + model[0]);
  next.send(review());
  await q.wait(other, 'empty');
});

for (const [scenario, reason] of [
  ['another owner', /占用|持有/],
  ['dirty main', /正式工程|主线/], ['committed main', /正式工程|主线/], ['branch switch', /分支/],
  ['missing editor grant', /通道/], ['outside grant', /未获授权/],
]) {
  test('directory assets refuse the whole delivery without a commit or partial locks on ' + scenario, async t => {
    const { q, id, turn } = await editModel(t);
    const files = [...model];
    const other = q.create('并行制作');
    if (scenario === 'another owner') {
      // Simulate a reservation acquired after the directory grant but before the audit.
      q.store.control((s, tx) => s.versions.reserve({
        project: q.project, ticket: other, isolated: true, paths: [model[1]],
      }, tx.now));
    } else if (scenario === 'branch switch') {
      q.git('switch', '-qc', 'another-branch');
    } else if (scenario.endsWith(' main')) {
      q.write(model[1], 'producer');
      if (scenario === 'committed main') q.git('commit', '-am', 'producer model');
    } else {
      const extra = scenario === 'outside grant' ? 'Art/Other.png' : art + '/Material.uasset';
      files.push(extra);
      q.write(extra, 'unapproved', turn.cwd);
    }
    turn.send(review(...files));
    await expectHeld(q, id, reason);
    assert.deepEqual(retained(q, id), []);
    if (scenario === 'another owner') assert.deepEqual(retained(q, other), [model[1]]);
    assert.equal(q.git('-C', turn.cwd, 'rev-parse', 'HEAD'), turn.grant.workspace.base);
    for (const path of model) assert.equal(q.read(path, turn.cwd), 'offline\0' + path);
    if (scenario.endsWith(' main')) assert.equal(q.read(model[1]), 'producer');
  });
}

async function restartWithLegacyHold(t, q, id, turn) {
  await q.call('pause');
  turn.send({ status: 'blocked', result: '制作中断', verification: '未进入编辑器' });
  const job = await expectHeld(q, id, /制作中断/);
  const reason = '二进制资产须提前申请具体文件，无法按目录提交：' + model[0];
  q.store.control((s, tx) => s.update(s.job(job.id), 'held', reason, tx.now));
  const create = t.mock.method(q.center.providers.get('demo'), 'create');
  await q.restart();
  assert.equal(q.center.paused, true);
  q.center.pump();
  assert.equal(q.store.control(s => s.job(job.id).status), 'held');
  assert.deepEqual(retained(q, id), []);
  assert.equal(create.mock.callCount(), 0);
  return create;
}

test('legacy directory assets resume the original session once after explicit scheduler start', async t => {
  const { q, id, turn } = await editModel(t, true);
  const create = await restartWithLegacyHold(t, q, id, turn);
  await q.call('start');
  const resumed = await q.wait(id);
  assert.equal(resumed.id, turn.id);
  assert.equal(resumed.cwd, turn.cwd);
  assert.deepEqual(retained(q, id), model);
  for (const path of model) assert.equal(q.read(path, resumed.cwd), 'offline\0' + path);
  await q.call('start');
  resumed.send(review(...model));
  await q.wait(id, 'ready');
  assert.equal(create.mock.callCount(), 1);
});

test('legacy directory assets reject a dirty main before launch and leave ordinary holds alone', async t => {
  const { q, id, turn } = await editModel(t, true);
  const other = q.create('等待人工确认');
  await q.dispatch(other, { dynamic: false, paths: ['Source'], ue: false });
  (await q.wait(other)).send({ status: 'blocked', result: '需人工确认', verification: '未完成' });
  await expectHeld(q, other, /需人工确认/);
  q.write(model[1], 'unsaved main');
  const create = await restartWithLegacyHold(t, q, id, turn);
  await q.call('start');
  await expectHeld(q, id, /正式工程|主线/);
  q.center.pump();
  await expectHeld(q, other, /需人工确认/);
  assert.equal(create.mock.callCount(), 0);
  assert.deepEqual(retained(q, id), []);
  assert.equal(q.read(model[1]), 'unsaved main');
  assert.equal(q.read(model[1], turn.cwd), 'offline\0' + model[1]);
});

test('asset cycle with a single editor replans just the last claim and keeps both sessions and locks', async t => {
  const q = await setup(t);
  q.write('Test.uproject', '{}');
  q.git('add', 'Test.uproject');
  q.git('commit', '-qm', 'fake game');
  await q.call('limits', { limit: 2, ueLimit: 1 });
  const a = q.create('贴图 A'), b = q.create('贴图 B');
  const x = 'Content/X.uasset', y = 'Content/Y.uasset';
  await q.dispatch(a);
  await q.dispatch(b);
  (await q.wait(a)).send(claim([x]));
  const first = await q.wait(a);
  q.write(x, 'asset A', first.cwd);
  (await q.wait(b)).send(claim([y]));
  const job = id => q.center.snapshot(q.project).jobs.find(j => j.ticket === id);
  for (let n = 0; n < 500 && !job(b).request; n++) await sleep(60);
  assert.ok(job(b).request);
  first.send(claim([x, y]));
  const second = await q.wait(b);
  q.write(y, 'asset B', second.cwd);
  second.send(claim([x, y]));
  const replan = await q.wait(b);
  assert.equal(replan.id, second.id);
  assert.equal(replan.cwd, second.cwd);
  assert.ok(replan.grant.readOnly);
  assert.deepEqual(replan.grant.git.pending, [y]);
  assert.equal(job(b).waitCycle.length, 3);
  assert.deepEqual(job(a).waitingFor, [b]);
  assert.equal(q.center.snapshot(q.project).active, 2);
  assert.deepEqual(retained(q, a), [x]);
  assert.deepEqual(retained(q, b), [y]);
  replan.send(review(y));
  await q.approve(await q.wait(b, 'ready'));
  const next = await q.wait(a);
  assert.equal(next.id, first.id);
  assert.equal(q.read(x, next.cwd), 'asset A');
  assert.equal(q.read(y, next.cwd), 'asset B');
  next.send(review(x));
  await q.approve(await q.wait(a, 'ready'));
  assert.equal(q.center.snapshot(q.project).active, 0);
  assert.deepEqual(q.center.snapshot(q.project).assetLocks, []);
});

test('a repair borrows the frozen parent asset without exposing its directory to a third job', async t => {
  const q = await setup(t);
  await q.call('limits', { limit: 1, ueLimit: 1 });
  const a = q.create('原始需求'), file = 'Source/A.cpp', image = 'Art/Scene.png';
  await q.dispatch(a, { dynamic: false, paths: [file, image], ue: false });
  const first = await q.wait(a);
  q.write(image, 'image', first.cwd);
  q.write(file, 'task change\n', first.cwd);
  q.write(file, 'main change\n');
  q.git('commit', '-qam', 'parallel change');
  first.send(review(file, image));
  const parent = await q.wait(a, 'fixing');
  const b = parent.repairTicket, c = q.create('第三方');
  await q.dispatch(c, { dynamic: false, paths: [image], ue: false });
  await q.dispatch(b);
  const repair = await q.wait(b);
  repair.send(claim([file, 'Art']));
  const edit = await q.wait(b);
  assert.equal(edit.id, repair.id);
  assert.equal(q.read(image, edit.cwd), 'image');
  assert.equal(q.center.snapshot(q.project).active, 1);
  assert.deepEqual(retained(q, a), [image]);
  assert.deepEqual(retained(q, b), []);
  q.write(file, 'resolved\n', edit.cwd);
  q.write(image, 'updated image', edit.cwd);
  edit.send(claim([file, image]));
  const finish = await q.wait(b);
  assert.deepEqual(retained(q, a), [image]);
  assert.deepEqual(retained(q, b), []);
  assert.ok(q.center.snapshot(q.project).jobs.find(j => j.ticket === c).waitingFor.includes(a));
  finish.send(review(file, image));
  await q.approve(await q.wait(b, 'ready'));
  const third = await q.wait(c);
  assert.equal(q.read(image, third.cwd), 'updated image');
  assert.equal(q.read(file, third.cwd), 'resolved\n');
  assert.deepEqual(retained(q, a), []);
  third.send(review());
  await q.wait(c, 'empty');
});

test('restart after grant before launch verifies unused assets while keeping the same reservation and session', async t => {
  const q = await setup(t);
  const id = q.create('启动中断'), image = 'Art/Unused.png';
  await q.dispatch(id);
  const first = await q.wait(id);
  await q.call('pause');
  first.send(claim([image]));
  await Promise.all([...q.center.runners.values()].map(r => r.done));
  const job = q.store.control((s, tx) => {
    const [waiting] = s.current();
    s.grant(waiting, tx.now);
    return waiting.id;
  });
  assert.deepEqual(retained(q, id), [image]);
  await q.restart();
  await Promise.all([...q.center.workshop.inflight]);
  assert.ok(q.center.paused);
  assert.deepEqual(retained(q, id), []);
  const held = await expectHeld(q, id, /启动中断/);
  assert.equal(held.id, job);
  assert.deepEqual(held.paths, []);
  assert.equal(q.center.snapshot(q.project).active, 1);
  await q.call('start');
  await q.call('jobs/' + job + '/resume');
  const resumed = await q.wait(id);
  assert.equal(resumed.id, first.id);
  assert.ok(resumed.grant.readOnly);
  resumed.send(review());
  await q.wait(id, 'empty');
});

test('a failed provider connection after sync returns a clean new reservation', async t => {
  const q = await setup(t);
  const id = q.create('启动失败'), image = 'Art/New.png';
  await q.dispatch(id);
  const first = await q.wait(id);
  q.center.providers.get('demo').create = async () => { throw Error('offline'); };
  first.send(claim([image]));
  const held = await expectHeld(q, id, /连接/);
  assert.deepEqual(retained(q, id), []);
  assert.deepEqual(held.paths, []);
  assert.equal(q.center.snapshot(q.project).active, 1);
  assert.equal(existsSync(join(first.cwd, image)), false);
});

test('prerequisites must belong to the active game, target branch and actual checkout history', async t => {
  const q = await setup(t);
  const a = q.create('前置'), b = q.create('后续');
  const first = await deliver(q, a, 'Source/A.cpp', 'new API');
  await cacheResult(q, first.job);
  async function rejected(reason) {
    await q.dispatch(b, { dependsOn: [a] });
    const job = q.center.snapshot(q.project).jobs.find(j => j.ticket === b);
    await q.center.runners.get(job.id)?.done;
    const result = q.store.control(s => s.job(job.id));
    assert.equal(result.status, 'failed');
    assert.match(result.reason, reason);
    assert.equal(q.turns.has(b), false);
    assert.equal(q.center.snapshot(q.project).active, 0);
  }
  q.git('switch', '-qc', 'other');
  await rejected(/前置需求.*其他分支/);
  q.git('branch', '-m', 'main', 'original');
  q.git('switch', '-qc', 'main', first.plan.target);
  await rejected(/不包含所有前置交付/);
  const other = repo(t);
  await q.call('settings', { ...q.save, cwd: other.cwd });
  assert.equal(q.center.snapshot(q.project).prerequisites.some(t => t.id === a), false);
  await assert.rejects(q.dispatch(b, { dependsOn: [a] }), /前置需求/);
});

test('undo invalidates a pending dependent even after verification, redo reuses its frozen delivery', async t => {
  const q = await setup(t);
  const a = q.create('前置'), b = q.create('后续'), file = 'Source/B.cpp';
  const first = await deliver(q, a, 'Source/A.cpp', 'new API');
  await cacheResult(q, first.job);
  async function operation(opts) {
    const body = { ticket: a, actor, ...opts };
    const { token } = await q.call('work/history-preview', body);
    const order = await q.call('work/history-apply', { ...body, token });
    return q.wait(order.ticket, 'ready');
  }
  const undo = await operation({ mode: 'latest' });
  await q.dispatch(b, { dependsOn: [a], dynamic: false, paths: [file], ue: false });
  const edit = await q.wait(b);
  q.write(file, 'requires new API', edit.cwd);
  edit.send(review(file));
  await q.op(await q.wait(b, 'ready'), 'load');
  await q.op(await q.item(b), 'pass');
  const checked = await q.item(b);
  await q.op(undo, 'load');
  await q.op(await q.item(undo.ticket), 'pass');
  q.store.control((s, tx) => s.versions.edit(s.versions.get(undo.job), 'publishing', {}, tx.now));
  q.git('merge', '--ff-only', undo.plan.candidate);
  await q.restart();
  await q.call('start');
  // The old prerequisite is still an ancestor, but its change has already been undone.
  await q.op(await q.item(b), 'retry');
  assert.match((await q.wait(b, 'blocked')).reason, /前置需求/);
  // Queue while undo is awaiting its receipt. Once undone the prerequisite
  // is no longer offered, but this waiter still needs the redo to proceed.
  const waiting = q.create('等待恢复前置');
  await q.dispatch(waiting, { dependsOn: [a] });
  await q.op(await q.item(undo.ticket), 'publish');
  await Promise.all([...q.center.workshop.inflight]);
  const blocked = await q.item(b);
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.reason, /前置需求/);
  assert.equal(blocked.tip, checked.tip);
  assert.equal(q.read(file), 'base\n');
  await assert.rejects(q.op(checked, 'publish'));
  const queued = q.center.snapshot(q.project).jobs.find(j => j.ticket === waiting);
  assert.deepEqual(queued.waitingFor, [a]);
  const redo = await operation({ mode: 'redo', job: undo.job });
  await q.call('jobs/' + queued.id + '/cancel', { controlRevision: queued.controlRevision });
  await q.approve(redo);
  const fresh = await q.wait(b, 'ready');
  assert.equal(fresh.tip, checked.tip);
  assert.notEqual(fresh.plan.target, checked.plan.target);
  await q.op(fresh, 'load');
  await q.op(await q.item(b), 'pass');
  const publishing = q.op(await q.item(b), 'publish');
  assert.throws(() => q.store.action(a, 'reopen', { actor, text: 'late' }), /后续需求正在启动或合入/);
  await publishing;
  assert.equal(q.read(file), 'requires new API');
});

test('reopened prerequisite prevents publication even when the validated Git target is unchanged', async t => {
  const q = await setup(t);
  const a = q.create('前置'), b = q.create('后续'), file = 'Source/B.cpp';
  const first = await deliver(q, a, 'Source/A.cpp', 'new API');
  await cacheResult(q, first.job);
  await q.dispatch(b, { dependsOn: [a], dynamic: false, paths: [file], ue: false });
  assert.throws(() => q.store.action(a, 'reopen', { actor, text: 'early' }), /后续需求正在启动或合入/);
  const edit = await q.wait(b);
  q.write(file, 'depends on A', edit.cwd);
  edit.send(review(file));
  await q.op(await q.wait(b, 'ready'), 'load');
  await q.op(await q.item(b), 'pass');
  q.store.action(a, 'reopen', { actor, text: 'fix API' });
  await assert.rejects(q.dispatch(a, { dependsOn: [b] }), /循环/);
  await assert.rejects(q.op(await q.item(b), 'publish'), /前置需求/);
  assert.equal(q.git('rev-parse', 'HEAD'), first.plan.candidate);
  assert.equal(q.read(file), 'base\n');
  const held = await q.item(b);
  assert.equal(held.interrupted, false);
  await q.op(held, 'withdraw', { confirm: held.tip });
  assert.equal(q.center.snapshot(q.project).active, 0);
  const { token } = q.store.action(a, 'claim', { actor });
  q.store.action(a, 'submit', { actor, token, text: '人工返工' });
  assert.equal(q.store.control(s => s.versions.satisfied(a)), false);
  await assert.rejects(q.dispatch(b, { dependsOn: [a] }), /前置需求/);
});

test('prerequisites survive restart, reject cycles and wait without checkout through merge, not acceptance', async t => {
  const q = await setup(t);
  const a = q.create('前置'), b = q.create('后续'), file = 'Source/A.cpp';
  await q.dispatch(b, { dependsOn: [a] });
  await assert.rejects(q.dispatch(a, { dependsOn: [b] }), /循环/);
  await q.restart();
  await q.call('start');
  assert.equal(q.center.snapshot(q.project).active, 0);
  await q.dispatch(a, { dynamic: false, paths: [file], ue: false });
  const edit = await q.wait(a);
  q.write(file, 'merged\n', edit.cwd);
  edit.send(review(file));
  const ready = await q.wait(a, 'ready');
  const queued = q.center.snapshot(q.project).jobs.find(j => j.ticket === b);
  assert.deepEqual(queued.waitingFor, [a]);
  assert.equal(queued.status, 'queued');
  assert.ok(!q.store.control(s => s.versions.get(queued.id).task));
  await q.approve(ready);
  const next = await q.wait(b);
  assert.equal(q.read(file, next.cwd), 'merged\n');
  next.send(review());
  await q.wait(b, 'empty');
});

test('resolve-sync reopens only a pre-delivery text conflict in the same session and publishes the result', async t => {
  const q = await setup(t, { automatic: true });
  const id = q.create('原会话协调同一行'), source = 'Source/A.cpp', other = 'Source/B.cpp';
  await q.dispatch(id);
  (await q.wait(id)).send(claim([source, other]));
  const edit = await q.wait(id);
  q.write(source, 'local line\n', edit.cwd);
  q.write(other, 'prior work\n', edit.cwd);
  q.write(source, 'external line\n');
  q.git('commit', '-qam', 'external text');
  const head = q.git('rev-parse', 'HEAD');
  edit.send(claim([model[0]]));
  const first = await expectHeld(q, id, /文本冲突/);
  const path = 'jobs/' + first.id + '/';
  await q.call(path + 'sync-resume', { updatedAt: first.updatedAt });
  const held = await expectHeld(q, id, /文本冲突/);
  assert.equal(held.canResolve, true);
  assert.deepEqual(held.syncConflicts, [source]);
  assert.deepEqual(retained(q, id), []);
  assert.equal(q.read(source, edit.cwd), 'local line\n');
  await assert.rejects(q.call(path + 'resolve-sync', { updatedAt: first.updatedAt }), { status: 409 });
  await q.call(path + 'resolve-sync', { updatedAt: held.updatedAt });
  const fix = await q.wait(id);
  assert.equal(fix.id, edit.id);
  assert.equal(fix.cwd, edit.cwd);
  assert.equal(fix.grant.workspace.base, head);
  assert.deepEqual(fix.grant.paths, [source]);
  assert.equal(fix.grant.readOnly, false);
  assert.equal(fix.grant.ue, false);
  assert.match(q.read(source, fix.cwd), /^<<<<<<< [^\n]*\nlocal line\n=======\nexternal line\n>>>>>>> /);
  assert.equal(q.read(source), 'external line\n');
  fix.send(review(source, other));
  const unresolved = await expectHeld(q, id, /冲突标记/);
  assert.equal(unresolved.canSync, false);
  assert.equal(q.git('rev-parse', 'HEAD'), head);
  await q.call(path + 'resume');
  const retry = await q.wait(id);
  assert.equal(retry.id, edit.id);
  assert.deepEqual(retry.grant.paths, [source]);
  q.write(source, 'local and external\n', retry.cwd);
  retry.send(review(source, other));
  const merged = await q.wait(id, 'merged');
  assert.equal(merged.job, first.id);
  assert.equal(q.read(source), 'local and external\n');
  assert.equal(q.read(other), 'prior work\n');
  assert.equal(q.center.snapshot(q.project).active, 0);
});

test('a failed post-merge status keeps the applied commit and its locks until a clean retry', async t => {
  const q = await setup(t);
  const ticket = q.create('合入后发现其他工作文件'), image = 'Art/Logo.png';
  const files = ['.gitignore', image];
  await q.dispatch(ticket, { dynamic: false, paths: files, ue: false });
  const turn = await q.wait(ticket);
  // This ignored producer file becomes visible only after the fast-forward.
  q.write('Saved/producer.txt', 'keep');
  q.write('.gitignore', 'Saved/cache/\n', turn.cwd);
  q.write(image, 'asset', turn.cwd);
  turn.send(review(...files));
  await q.op(await q.wait(ticket, 'ready'), 'load');
  await q.op(await q.item(ticket), 'pass');
  const passed = await q.item(ticket);
  await assert.rejects(q.op(passed, 'publish'), /合入后检查/);
  assert.equal(q.git('rev-parse', 'HEAD'), passed.plan.candidate);
  assert.equal(q.read('Saved/producer.txt'), 'keep');
  const pending = await q.item(ticket);
  assert.ok(pending.interrupted);
  assert.deepEqual(retained(q, ticket), [image]);
  assert.deepEqual(q.store.control(s => s.versions.startBarriers(q.project)), [ticket]);
  await assert.rejects(q.op(pending, 'withdraw', { confirm: pending.tip }), /已进入目标分支/);
  await assert.rejects(q.op(pending, 'retry'), /已进入目标分支/);
  assert.throws(() => q.store.action(ticket, 'reopen', { actor, text: '退回' }), /重试合入/);
  q.write('.git/info/exclude', '/Saved/producer.txt\n');
  await q.op(pending, 'publish');
  assert.equal(q.read('Saved/producer.txt'), 'keep');
  assert.equal(q.git('rev-parse', 'HEAD'), passed.plan.candidate);
  assert.deepEqual(retained(q, ticket), []);
  assert.equal(q.store.get(ticket).events.filter(e => e.action === 'merge').length, 1);
});

test('reconcile an interrupted merge after the producer advances HEAD and build the latest checkout', async t => {
  const q = await setup(t);
  addUE(q);
  const ticket = q.create('合入后继续提交'), file = 'Source/A.cpp';
  await q.dispatch(ticket, { dynamic: false, paths: [file], ue: true });
  const turn = await q.wait(ticket);
  q.write(file, 'integrated code', turn.cwd);
  turn.send(review(file));
  await q.op(await q.wait(ticket, 'ready'), 'load');
  await q.op(await q.item(ticket), 'pass');
  const passed = await q.item(ticket);
  q.store.control((s, tx) => s.versions.edit(s.versions.get(passed.job), 'publishing', {}, tx.now));
  q.git('merge', '--ff-only', passed.plan.candidate);
  q.write('notes.md', 'producer');
  q.git('commit', '-qam', 'later work');
  const head = q.git('rev-parse', 'HEAD');
  await q.restart();
  useMainBuilder(q, 0);
  await q.call('start');
  const pending = await q.item(ticket);
  await assert.rejects(q.op(pending, 'withdraw', { confirm: pending.tip }), /已进入目标分支/);
  await q.op(pending, 'publish');
  const row = await q.wait(ticket, 'merged');
  assert.equal(row.merged, passed.plan.candidate);
  assert.equal(row.mainBuild.commit, head);
  assert.equal(row.mainBuild.state, 'succeeded');
  assert.equal(JSON.parse(q.read('Saved/main-build.jsonl')).candidate, head);
  assert.equal(q.git('rev-parse', 'HEAD'), head);
  assert.equal(q.read('notes.md'), 'producer');
  assert.deepEqual(q.store.control(s => s.versions.startBarriers(q.project)), []);
  assert.equal(q.store.get(ticket).events.filter(e => e.action === 'merge').length, 1);
  q.store.action(ticket, 'accept', { actor });
  const preview = await q.call('work/history-preview', { ticket, mode: 'latest', actor });
  assert.deepEqual(preview.files, [file]);
});

test('resume reconciles only the single host-frozen child after a lost SQLite receipt', async t => {
  const { q, id, turn } = await editModel(t);
  const board = q.center.workshop;
  const finish = board.finish.bind(board);
  board.finish = async (...args) => {
    await finish(...args);
    throw Object.assign(new Error('模拟失去回执'), { safe: true });
  };
  turn.send(review(...model));
  const held = await expectHeld(q, id, /模拟失去回执/);
  const head = q.git('-C', turn.cwd, 'rev-parse', 'HEAD');
  assert.notEqual(head, (await q.item(id)).task.head);
  await q.restart();
  await q.call('start');
  await q.call('jobs/' + held.id + '/resume');
  const resumed = await q.wait(id);
  assert.equal(resumed.grant.workspace.base, head);
  assert.deepEqual(resumed.grant.git.pending, []);
  assert.deepEqual(retained(q, id), model);
  resumed.send(review());
  const ready = await q.wait(id, 'ready');
  assert.equal(ready.tip, head);
  assert.deepEqual(ready.files, model);
  await q.approve(ready);
  assert.equal(q.git('rev-parse', 'HEAD'), head);
  assert.deepEqual(retained(q, id), []);
});

test('resume refuses a clean external task commit even with the same submission title', async t => {
  const q = await setup(t);
  const id = q.create('外部提交'), file = 'notes.md';
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  turn.send({ status: 'blocked', result: '人工检查', verification: '保留' });
  const held = await expectHeld(q, id, /人工检查/);
  q.write(file, 'foreign', turn.cwd);
  q.git('-C', turn.cwd, 'commit', '-qam', 'QuestBoard #' + id + ' 外部提交');
  await q.call('jobs/' + held.id + '/resume');
  await expectHeld(q, id, /外部修改/);
  assert.equal((await q.item(id)).task.head, turn.grant.workspace.base);
  assert.equal(q.read(file, turn.cwd), 'foreign');
});

test('a normal ready version detects an external merge before auto-retarget and builds its real delta once', async t => {
  const q = await setup(t);
  addUE(q);
  useMainBuilder(q, 0);
  const ticket = q.create('手动合入任务分支'), file = 'Source/A.cpp';
  await q.dispatch(ticket, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(ticket);
  q.write(file, 'manual integration', turn.cwd);
  turn.send(review(file));
  const ready = await q.wait(ticket, 'ready');
  q.git('merge', '--no-ff', '-m', 'merge outside board', ready.tip);
  const merged = q.git('rev-parse', 'HEAD');
  q.validators.clear();
  q.center.pump();
  const blocked = await q.wait(ticket, 'blocked');
  assert.equal(blocked.plan.target, ready.plan.target);
  assert.match(blocked.reason, /外部合入/);
  assert.equal(q.git('rev-parse', 'HEAD'), merged);
  await q.op(blocked, 'retry');
  const verified = await q.wait(ticket, 'ready');
  assert.equal(verified.plan.externalHead, merged);
  assert.deepEqual(verified.plan.delta, [file]);
  assert.ok(verified.manualOnly);
  await q.approve(verified);
  const done = await q.wait(ticket, 'merged');
  assert.equal(done.merged, merged);
  assert.equal(done.mainBuild.state, 'succeeded');
  assert.equal(JSON.parse(q.read('Saved/main-build.jsonl')).candidate, merged);
  assert.equal(q.git('rev-parse', 'HEAD'), merged);
  q.store.action(ticket, 'accept', { actor });
  assert.deepEqual((await q.call('work/history-preview', { ticket, mode: 'latest', actor })).files, [file]);
});

test('normal passed delivery retains evidence of an external merge that discarded its changes', async t => {
  const q = await setup(t);
  const ticket = q.create('外部合入时丢弃任务内容'), file = 'Source/B.cpp';
  await q.dispatch(ticket, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(ticket);
  q.write(file, 'do not lose', turn.cwd);
  turn.send(review(file));
  await q.op(await q.wait(ticket, 'ready'), 'load');
  await q.op(await q.item(ticket), 'pass');
  const passed = await q.item(ticket);
  q.git('merge', '--no-ff', '-s', 'ours', '-m', 'keep main only', passed.tip);
  const head = q.git('rev-parse', 'HEAD');
  await assert.rejects(q.op(passed, 'retry'), /不一致/);
  await assert.rejects(q.op(passed, 'withdraw', { confirm: passed.tip }), /已进入目标分支/);
  await q.op(passed, 'withdraw', { confirm: passed.tip, confirmHead: head });
  assert.equal(q.git('rev-parse', 'HEAD'), head);
  assert.equal(q.store.get(ticket).status, 'open');
  assert.equal(q.read(file), 'base\n');
});

test('history warns about concurrent identical changes and direct dependencies without expanding the undo', async t => {
  const q = await setup(t);
  const file = 'notes.md', source = 'Source/B.cpp', other = 'Source/A.cpp';
  const [a, b, same, code, qa] = ['开关', '同一开关', '完全重叠', '代码依赖', '只读检查'].map(q.create);
  const edit = async (ticket, paths, dependsOn) => {
    await q.dispatch(ticket, { dynamic: false, paths, ue: false, dependsOn });
    return q.wait(ticket);
  };
  const first = await edit(a, [file]);
  const second = await edit(b, [file, source]);
  const duplicate = await edit(same, [file]);
  for (const turn of [first, second, duplicate]) q.write(file, 'enabled', turn.cwd);
  q.write(source, 'new feature', second.cwd);
  const approve = async (ticket, turn, ...paths) => {
    turn.send(review(...paths));
    const v = await q.wait(ticket, 'ready');
    await q.approve(v);
    q.store.action(ticket, 'accept', { actor });
    return v.plan.delta;
  };
  await approve(a, first, file);
  assert.deepEqual(await approve(b, second, file, source), [source]);
  assert.deepEqual(await approve(same, duplicate, file), []);
  const codeTurn = await edit(code, [other], [a]);
  q.write(other, 'requires feature', codeTurn.cwd);
  await approve(code, codeTurn, other);
  await q.dispatch(qa, { dependsOn: [a] });
  (await q.wait(qa)).send(review());
  await q.wait(qa, 'empty');
  const records = (await q.call('work/history')).items;
  const empty = records.find(v => v.ticket === same);
  assert.ok(empty.noChanges && !empty.canUndo);
  await assert.rejects(q.call('work/history-preview', { ticket: same, mode: 'job', job: empty.job }), /没有已验收/);
  const result = await q.call('work/history-preview', { ticket: a, mode: 'latest', actor });
  assert.deepEqual(result.files, [file]);
  const related = new Map(result.related.map(row => [row.ticket, row]));
  for (const ticket of [b, same]) assert.deepEqual(related.get(ticket).files, [file]);
  for (const ticket of [code, qa]) {
    assert.equal(related.get(ticket).dependency, true);
    assert.deepEqual(related.get(ticket).files, []);
  }
});

test('an external no-ff merge requires fresh verification and history reverses only the first-parent interval', async t => {
  const q = await setup(t);
  const id = q.create('外部合入'), file = 'Art/Splash.png';
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'splash', turn.cwd);
  turn.send(review(file));
  await q.op(await q.wait(id, 'ready'), 'load');
  await q.op(await q.item(id), 'pass');
  const passed = await q.item(id);
  q.store.control((s, tx) => s.versions.edit(s.versions.get(passed.job), 'publishing', {}, tx.now));
  q.write('notes.md', 'producer before');
  q.git('commit', '-qam', 'advance first');
  const target = q.git('rev-parse', 'HEAD');
  q.git('merge', '--no-ff', '-m', 'manual merge', passed.tip);
  const merged = q.git('rev-parse', 'HEAD');
  q.write('notes.md', 'producer after');
  q.git('commit', '-qam', 'advance later');
  const head = q.git('rev-parse', 'HEAD');
  await q.restart();
  await q.call('start');
  await assert.rejects(q.op(await q.item(id), 'publish'), /重新组合/);
  const interrupted = await q.item(id);
  await assert.rejects(q.op(interrupted, 'withdraw', { confirm: interrupted.tip }), /已进入目标分支/);
  await q.op(interrupted, 'retry');
  const candidate = await q.wait(id, 'ready');
  assert.equal(candidate.plan.target, target);
  assert.equal(candidate.plan.candidate, merged);
  assert.equal(candidate.plan.externalHead, head);
  assert.equal(candidate.evidence, null);
  assert.ok(candidate.manualOnly);
  assert.deepEqual(q.store.control(s => s.versions.startBarriers(q.project)), [id]);
  await q.approve(candidate);
  assert.equal((await q.wait(id, 'merged')).merged, merged);
  assert.equal(q.git('rev-parse', 'HEAD'), head);
  assert.deepEqual(q.store.control(s => s.versions.startBarriers(q.project)), []);
  q.store.action(id, 'accept', { actor });
  const preview = await q.call('work/history-preview', { ticket: id, mode: 'latest', actor });
  assert.deepEqual(preview.files, [file]);
});

test('a no-change delivery cannot certify a newer prerequisite absent from its worktree', async t => {
  const q = await setup(t);
  const a = q.create('上游检查'), b = q.create('下游验证');
  async function check() {
    await q.dispatch(a);
    const turn = await q.wait(a);
    const job = q.center.snapshot(q.project).jobs.find(j => j.ticket === a && j.status === 'running');
    const { done } = q.center.runners.get(job.id);
    turn.send(review());
    await done;
    assert.equal(q.store.control(s => s.versions.get(job.id).state), 'empty');
  }
  await check();
  await q.dispatch(b, { dependsOn: [a] });
  const prior = await q.wait(b);
  q.store.action(a, 'reopen', { actor, text: '对新版本复查' });
  q.write('notes.md', 'new revision');
  q.git('commit', '-qam', 'producer update');
  await check();
  assert.notEqual(prior.grant.workspace.base, q.git('rev-parse', 'HEAD'));
  prior.send(review());
  await expectHeld(q, b, /不包含所有前置交付/);
  assert.equal(q.store.get(b).status, 'active');
  assert.equal(q.store.control(s => s.versions.satisfied(b)), false);
});

test('an external merge that fails new verification can be declined without rolling back the target', async t => {
  const q = await setup(t);
  const id = q.create('外部合入复验失败'), file = 'Source/A.cpp';
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'change', turn.cwd);
  turn.send(review(file));
  await q.op(await q.wait(id, 'ready'), 'load');
  await q.op(await q.item(id), 'pass');
  const passed = await q.item(id);
  q.git('merge', '--no-ff', '-m', 'manual merge', passed.tip);
  const head = q.git('rev-parse', 'HEAD');
  q.store.control((s, tx) => s.versions.edit(s.versions.get(passed.job), 'passed', { interrupted: true }, tx.now));
  await q.op(await q.item(id), 'retry');
  await q.op(await q.item(id), 'load');
  await q.op(await q.item(id), 'fail', { note: '复验未通过' });
  const blocked = await q.item(id);
  assert.equal(blocked.state, 'blocked');
  await assert.rejects(q.op(blocked, 'withdraw', { confirm: blocked.tip }), { status: 409 });
  await q.op(blocked, 'withdraw', { confirm: blocked.tip, confirmHead: head });
  assert.equal(q.store.get(id).status, 'open');
  assert.equal(q.git('rev-parse', 'HEAD'), head);
  assert.deepEqual(q.store.control(s => s.versions.startBarriers(q.project)), []);
});

test('a mismatched external merge can only be withdrawn against the explicitly confirmed main head', async t => {
  const q = await setup(t);
  const id = q.create('外部丢弃改动'), file = 'Art/Splash.png';
  await q.dispatch(id, { dynamic: false, paths: [file], ue: false });
  const turn = await q.wait(id);
  q.write(file, 'splash', turn.cwd);
  turn.send(review(file));
  await q.op(await q.wait(id, 'ready'), 'load');
  await q.op(await q.item(id), 'pass');
  const passed = await q.item(id);
  q.store.control((s, tx) => s.versions.edit(s.versions.get(passed.job), 'publishing', {}, tx.now));
  q.git('merge', '--no-ff', '-s', 'ours', '-m', 'ignore incoming tree', passed.tip);
  const head = q.git('rev-parse', 'HEAD');
  await q.restart();
  await q.call('start');
  const item = await q.wait(id, 'passed');
  await assert.rejects(q.op(item, 'retry'), /不一致/);
  await assert.rejects(q.op(item, 'withdraw', { confirm: item.tip }), /已进入目标分支/);
  await assert.rejects(q.op(item, 'withdraw', { confirm: item.tip, confirmHead: passed.plan.target }), /刷新/);
  assert.deepEqual(retained(q, id), [file]);
  await q.op(item, 'withdraw', { confirm: item.tip, confirmHead: head });
  assert.equal(q.store.get(id).status, 'open');
  assert.equal(q.store.get(id).events.some(e => e.action === 'merge'), false);
  assert.deepEqual(retained(q, id), []);
  assert.equal(q.git('rev-parse', 'HEAD'), head);
  assert.ok(!existsSync(join(q.cwd, file)));
});

test('a reopened input can run at capacity, respects retained assets and wakes frozen work without moving HEAD', async t => {
  const q = await setup(t);
  await q.call('limits', { limit: 1, ueLimit: 1 });
  const a = q.create('前置'), b = q.create('交付'), file = 'Art/Splash.png';
  const original = await deliver(q, a, 'Source/A.cpp', 'API');
  await cacheResult(q, original.job);
  const scope = { dynamic: false, paths: [file], ue: false };
  await q.dispatch(b, { ...scope, dependsOn: [a] });
  const edit = await q.wait(b);
  q.store.action(a, 'reopen', { actor, text: '重新检查' });
  q.write(file, 'splash', edit.cwd);
  edit.send(review(file));
  const blocked = await q.wait(b, 'blocked');
  assert.match(blocked.reason, /前置需求/);
  const unrelated = q.create('普通任务');
  await q.dispatch(unrelated);
  await q.dispatch(a, scope);
  const queued = ticket => q.center.snapshot(q.project).jobs.find(j => j.ticket === ticket && j.status === 'queued');
  assert.match(queued(a).reason, /资产循环等待.*Splash.png/);
  assert.deepEqual(retained(q, b), [file]);
  await q.call('jobs/' + queued(a).id + '/cancel');
  await q.dispatch(a);
  const reviewTurn = await q.wait(a);
  assert.equal(q.center.snapshot(q.project).physical, 1);
  assert.match(queued(unrelated).reason, /名额已满/);
  reviewTurn.send(review());
  await q.wait(a, 'empty');
  q.center.pump();
  const restored = await q.wait(b, 'ready');
  assert.equal(restored.tip, blocked.tip);
  assert.equal(restored.plan.target, original.plan.candidate);
  assert.equal(q.git('rev-parse', 'HEAD'), original.plan.candidate);
  assert.ok(queued(unrelated));
  await q.approve(restored);
  assert.deepEqual(retained(q, b), []);
  (await q.wait(unrelated)).send(review());
  await q.wait(unrelated, 'empty');
});

test('no-change diagnosis can finish on a failed build while acceptance and dependants still wait for retry', async t => {
  const q = await setup(t, { automatic: true });
  addUE(q);
  useMainBuilder(q, 42);
  const a = q.create('编译错误'), b = q.create('下游'), file = 'Source/A.cpp';
  const input = q.create('原始前置检查');
  await q.dispatch(input);
  (await q.wait(input)).send(review());
  const base = await q.wait(input, 'empty');
  await q.dispatch(a, { dynamic: false, paths: [file], ue: false, dependsOn: [input] });
  const edit = await q.wait(a);
  q.write(file, 'changed', edit.cwd);
  edit.send(review(file));
  const failed = await q.wait(a, 'merged');
  assert.equal(failed.mainBuild.state, 'failed');
  q.store.action(a, 'reopen', { actor, text: '排查环境问题' });
  await q.dispatch(a, { resumeFrom: failed.job });
  (await q.wait(a)).send(review());
  const report = await q.wait(a, 'empty');
  const diagnostic = q.store.control(s => s.versions.get(report.job));
  assert.deepEqual(diagnostic.dependsOn, [input]);
  assert.deepEqual(diagnostic.verified.map(r => r.commitId), [base.task.head, failed.merged]);
  assert.throws(() => q.store.action(a, 'accept', { actor }), /编译/);
  await q.dispatch(b, { dependsOn: [a] });
  assert.deepEqual(q.center.snapshot(q.project).jobs.find(j => j.ticket === b).waitingFor, [a]);
  useMainBuilder(q, 0);
  await q.op(await q.wait(a, 'merged'), 'retry-build');
  q.store.action(a, 'accept', { actor });
  const next = await q.wait(b);
  assert.equal(next.grant.workspace.base, failed.merged);
  next.send(review());
  await q.wait(b, 'empty');
});

test('a simultaneous automatic batch plans each delivery once against the preceding merge', async t => {
  const q = await setup(t, { automatic: true });
  const files = ['Source/A.cpp', 'Source/B.cpp', 'notes.md'];
  const batch = [];
  for (const file of files) {
    const ticket = q.create(file);
    await q.dispatch(ticket, { dynamic: false, paths: [file], ue: false });
    batch.push({ ticket, file, turn: await q.wait(ticket) });
  }
  await q.call('pause');
  for (const { turn, file } of batch) {
    q.write(file, 'edit ' + file, turn.cwd);
    turn.send(review(file));
  }
  await Promise.all(batch.map(({ ticket }) => q.wait(ticket, 'waiting')));
  const workshop = q.center.workshop;
  const prepare = workshop.prepare.bind(workshop);
  const plans = [];
  workshop.prepare = v => { plans.push(v.ticket); return prepare(v); };
  let head = q.git('rev-parse', 'HEAD');
  await q.call('start');
  await Promise.all(batch.map(({ ticket }) => q.wait(ticket, 'merged')));
  assert.equal(plans.length, 3);
  for (const ticket of plans) {
    const v = await q.wait(ticket, 'merged');
    assert.equal(v.evidence.target, head);
    head = v.merged;
  }
  assert.equal(q.git('rev-parse', 'HEAD'), head);
});

test('coordination sees the actual peer when a conflicting delivery arrives during its main build', async t => {
  const q = await setup(t);
  addUE(q);
  const a = q.create('主线功能'), b = q.create('并发功能'), file = 'Source/A.cpp';
  const scope = { dynamic: false, paths: [file], ue: false };
  await q.dispatch(a, scope);
  const left = await q.wait(a);
  await q.dispatch(b, scope);
  const right = await q.wait(b);
  q.write(file, 'left', left.cwd);
  q.write(file, 'right', right.cwd);
  left.send(review(file));
  const ready = await q.wait(a, 'ready');
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  q.center.workshop.runBuild = async () => { started.resolve(); await release.promise; };
  const publication = q.approve(ready);
  try {
    await Promise.race([started.promise, publication]);
    assert.equal((await q.item(a)).state, 'publishing');
    assert.equal(q.git('rev-parse', 'HEAD'), ready.plan.candidate);
    right.send(review(file));
    await q.wait(b, 'waiting');
    q.center.pump();
    assert.equal((await q.item(b)).state, 'waiting');
  } finally {
    release.resolve();
    await publication;
  }
  const fixing = await q.wait(b, 'fixing');
  const v = q.store.control(s => s.versions.get(fixing.job));
  assert.ok(v.sources.some(row => row.ticket === a && row.commit === ready.plan.candidate));
  assert.deepEqual(v.related, [a]);
});
