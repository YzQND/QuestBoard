import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { Center } from './center.mjs';
import { breakCycle } from './scheduling.mjs';

// Drive only the transactional state transitions. No provider, file access,
// running scheduler, real database or worktree is needed for these cases.
function setup(t, limit = 1) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const project = store.createProject({ name: '调度测试' }).id;
  const config = { provider: 'demo', mode: 'hybrid', engine: 'generic', isolated: true,
    model: '', cwd: tmpdir(), kind: 'auto', dynamic: true, paths: [], ue: false };
  store.control(q => {
    q.save(project, config);
    q.saveLimits({ limit, ueLimit: 1 });
  });
  const enqueue = (title, legacy = false) => {
    const { id } = store.create({ project, title, description: title });
    return store.control((q, tx) => {
      q.enqueue(tx.detail(id), config, tx.now);
      const v = q.versions.latest(id);
      // Recreate the exact pre-upgrade version data before the first claim.
      if (legacy) q.versions.edit(v, 'editing', { slotOwner: undefined }, tx.now);
      return v.job;
    });
  };
  const start = id => store.control((q, tx) => {
    const job = q.job(id);
    assert.ok(q.capacity().available(job));
    if (job.status === 'queued') tx.take(job);
    q.update(job, 'starting', '', tx.now);
    q.update(q.job(id), 'running', '', tx.now, 'session-' + id);
  });
  const submit = id => store.control((q, tx) => {
    const job = q.job(id);
    q.versions.edit(q.versions.get(id), 'waiting', {}, tx.now);
    tx.finish(job, '已交付', '验证通过');
    q.update(job, 'review', '', tx.now);
  });
  const center = new Center(store, new Map());
  return { store, project, enqueue, start, submit, config, snapshot: () => center.snapshot(project) };
}

test('old running and queued deliveries retain runner-only accounting, new deliveries hold until merged', t => {
  const { store, project, enqueue, start, submit, snapshot } = setup(t);
  const old = enqueue('旧任务', true), queued = enqueue('旧队列', true);
  start(old);
  const before = store.control(q => q.current());
  const fresh = enqueue('升级后分派');
  assert.deepEqual(store.control(q => q.current().filter(j => j.id !== fresh)), before);
  assert.equal(snapshot().active, 1);
  assert.deepEqual(snapshot().agentSlots, []);
  submit(old);
  assert.equal(snapshot().active, 0);
  start(queued);
  submit(queued);
  assert.equal(snapshot().active, 0);
  start(fresh);
  submit(fresh);
  assert.equal(snapshot().active, 1);
  assert.equal(snapshot().agentSlots[0].stage, 'waiting');
  assert.match(store.control(q => q.manualConflict(project)), /名额已满/);
  store.control((q, tx) => q.versions.edit(q.versions.get(fresh), 'merged', {}, tx.now));
  assert.equal(store.get(before[0].ticket).status, 'review');
  assert.equal(snapshot().active, 0);
});

test('dynamic wait and held locks reserve the last slot until the same job resumes or hands off', t => {
  const { store, enqueue, start, snapshot } = setup(t);
  const a = enqueue('保留资源'), b = enqueue('等待新名额');
  start(a);
  store.control((q, tx) => q.release(q.job(a), tx.now,
    { paths: ['Source'], ue: false, exclusive: false, reason: '开发' }));
  assert.equal(snapshot().agentSlots[0].stage, 'resources');
  store.control((q, tx) => {
    assert.ok(q.capacity().available(q.job(a)));
    assert.ok(!q.capacity().available(q.job(b)));
    q.grant(q.job(a), tx.now);
    q.update(q.job(a), 'held', '确认进程已停止', tx.now);
  });
  assert.equal(snapshot().agentSlots[0].stage, 'held');
  assert.equal(snapshot().active, 1);
  assert.ok(!store.control(q => q.capacity().available(q.job(b))));
  start(a);
  store.control((q, tx) => {
    q.update(q.job(a), 'held', '停止', tx.now);
    tx.finish(q.job(a), '人工移交');
    q.release(q.job(a), tx.now);
    q.update(q.job(a), 'handed', '交还', tx.now);
  });
  assert.equal(snapshot().active, 0);
  start(b);
  assert.equal(snapshot().agentSlots[0].job, b);
});

test('a pre-upgrade dynamic waiter can reclaim its asset before a new job reserves the last slot', t => {
  const { store, enqueue, start, submit, snapshot } = setup(t);
  const a = enqueue('升级前运行', true), b = enqueue('升级后派发');
  start(a);
  store.control((q, tx) => {
    q.versions.reserve({ ...q.job(a), paths: ['Content/Map.umap'] }, tx.now);
    q.release(q.job(a), tx.now, { paths: ['Content/Map.umap'], ue: true, exclusive: false, reason: '地图' });
    assert.ok(q.capacity().available(q.job(a)));
    assert.ok(!q.capacity().available(q.job(b)));
  });
  assert.match(snapshot().jobs.find(j => j.id === b).reason, /升级前/);
  store.control((q, tx) => q.grant(q.job(a), tx.now));
  submit(a);
  start(b);
  assert.equal(snapshot().agentSlots[0].job, b);
});

test('a three-way cycle withdraws only the newest claim once and pauses a repeated cycle without unlocking', t => {
  const { store, enqueue, start, snapshot } = setup(t, 3);
  const ids = ['A', 'B', 'C'].map(name => enqueue(name));
  ids.forEach(start);
  const files = ['Art/A.png', 'Art/B.png', 'Art/C.png'];
  store.control((q, tx) => {
    const claim = i => q.release(q.job(ids[i]), tx.now,
      { paths: [files[(i + 1) % 3]], ue: false, exclusive: false, reason: '继续' });
    ids.forEach((id, i) => {
      q.versions.reserve({ ...q.job(id), paths: [files[i]] }, tx.now);
      claim(i);
    });
    const detect = () => breakCycle(q, q.current(), q.versions.allLocks(), tx.now);
    assert.equal(detect(), true);
    const last = q.job(ids[2]);
    assert.ok(last.request.replan);
    assert.deepEqual(last.request.paths, []);
    assert.equal(detect(), false);
    q.grant(last, tx.now);
    q.update(q.job(last.id), 'running', '', tx.now);
    claim(2);
    assert.equal(detect(), true);
    assert.equal(q.job(last.id).status, 'held');
    assert.equal(q.job(last.id).request, null);
    assert.deepEqual(q.job(ids[0]).request.paths, [files[1]]);
    assert.deepEqual(q.job(ids[1]).request.paths, [files[2]]);
    assert.equal(detect(), false);
  });
  const state = snapshot();
  assert.equal(state.active, 3);
  assert.equal(state.physical, 0);
  assert.equal(state.assetLocks.length, 3);
});

test('publishing, interrupted publication and a failed build block fresh jobs even with spare slots', t => {
  const { store, project, enqueue, start, submit, snapshot } = setup(t, 2);
  const a = enqueue('项目版本'), b = enqueue('其他需求');
  start(a);
  submit(a);
  const set = (state, patch) => store.control((q, tx) => {
    const v = q.versions.get(a);
    q.versions.edit(v, state, patch, tx.now);
    return v.ticket;
  });
  const ticket = set('publishing', {});
  const check = () => {
    const current = snapshot();
    assert.equal(current.active, 1);
    assert.deepEqual(current.jobs.find(j => j.id === b).waitingFor, [ticket]);
    assert.ok(store.control(q => q.manualConflict(project)));
  };
  check();
  store.control((q, tx) => q.versions.recover(tx.now));
  check();
  assert.throws(() => store.action(ticket, 'reopen', { actor: '制作人', text: '调整' }), /重试合入/);
  set('merged', { buildPending: true, interrupted: false });
  check();
  set('merged', { buildPending: false });
  assert.equal(snapshot().jobs.find(j => j.id === b).reason, '');
  assert.equal(store.control(q => q.manualConflict(project)), '');
});

test('two returned deliveries cannot queue a fixed-scope cycle and keep their original assets', t => {
  const { store, project, enqueue, start, submit, config, snapshot } = setup(t, 2);
  const x = 'Art/A.png', y = 'Art/B.png';
  const returned = file => {
    const id = enqueue(file);
    start(id);
    const ticket = store.control((q, tx) => {
      const job = q.job(id);
      q.versions.reserve({ ...job, paths: [file] }, tx.now);
      q.versions.edit(q.versions.get(id), 'editing', { files: [file] }, tx.now);
      return job.ticket;
    });
    submit(id);
    store.action(ticket, 'reopen', { actor: '制作人', text: '返工' });
    return ticket;
  };
  const a = returned(x), b = returned(y);
  const rework = (ticket, paths) => store.control((q, tx) => {
    q.enqueue(tx.detail(ticket), { ...config, dynamic: false, paths }, tx.now);
  });
  rework(a, [y]);
  assert.throws(() => rework(b, [x]), /循环等待/);
  assert.equal(store.control(q => q.versions.latest(b).state), 'returned');
  assert.equal(store.control(q => q.versions.lockOwner(project, x)), a);
  assert.equal(store.control(q => q.versions.lockOwner(project, y)), b);
  rework(b, [y]);
  const jobs = snapshot().jobs.filter(j => j.status === 'queued');
  assert.deepEqual(jobs.find(j => j.ticket === a).waitingFor, [b]);
  assert.equal(jobs.find(j => j.ticket === b).reason, '');
});

test('two tickets with one failed repair build cannot run separate rework under the same slot', t => {
  const { store, enqueue, start, submit, config, snapshot } = setup(t);
  const a = enqueue('原需求'), b = enqueue('协调需求');
  const fail = (id, owner) => {
    start(id);
    submit(id);
    return store.control((q, tx) => {
      const row = q.versions.get(id);
      q.versions.edit(row, 'merged', { buildPending: true, slotOwner: owner ?? row.ticket }, tx.now);
      return row.ticket;
    });
  };
  // Construct the two receipts of a single merge, then return both tickets.
  store.control(q => q.saveLimits({ limit: 2, ueLimit: 1 }));
  const parent = fail(a), child = fail(b, parent);
  store.control(q => q.saveLimits({ limit: 1, ueLimit: 1 }));
  for (const ticket of [parent, child]) store.action(ticket, 'reopen', { actor: '验收', text: '修复编译' });
  const dispatch = ticket => store.control((q, tx) => {
    q.enqueue(tx.detail(ticket), config, tx.now);
    return q.versions.latest(ticket).job;
  });
  const fix = dispatch(child);
  assert.throws(() => dispatch(parent), /同一 Agent 名额/);
  start(fix);
  store.control((q, tx) => q.release(q.job(fix), tx.now, { paths: ['Source'], ue: false, reason: '修复' }));
  assert.throws(() => dispatch(parent), /同一 Agent 名额/);
  assert.equal(snapshot().agentSlots[0].job, fix);
  assert.equal(snapshot().active, 1);
});

test('a two-slot limit releases just the completed pipeline and keeps failed builds visible beyond history limits', t => {
  const { store, enqueue, start, submit, snapshot } = setup(t, 2);
  const a = enqueue('编译失败'), b = enqueue('验证中'), c = enqueue('下一条需求');
  start(a);
  start(b);
  submit(a);
  submit(b);
  const finish = (job, buildPending = false) => store.control((q, tx) => {
    q.versions.edit(q.versions.get(job), 'merged', { buildPending, task: { path: 'fixture' } }, tx.now);
  });
  finish(a, true);
  assert.equal(snapshot().active, 2);
  assert.ok(!store.control(q => q.capacity().available(q.job(c))));
  finish(b);
  assert.equal(snapshot().active, 1);
  start(c);
  assert.equal(snapshot().active, 2);
  submit(c);
  finish(c);
  for (let i = 0; i < 61; ++i) {
    const id = enqueue('后续需求 ' + i);
    start(id);
    submit(id);
    finish(id);
  }
  const [slot] = snapshot().agentSlots;
  assert.equal(slot.job, a);
  assert.equal(slot.stage, 'buildFailed');
  assert.equal(snapshot().jobs.filter(job => job.id === slot.job).length, 1);
  assert.ok(store.control(q => q.versions.list(slot.project).some(row => row.job === a)));
  assert.equal(store.get(slot.ticket).version.buildPending, true);
  assert.throws(() => store.action(slot.ticket, 'accept', { actor: '验收' }), /编译/);
  finish(a);
  assert.equal(store.get(slot.ticket).version, undefined);
  assert.equal(snapshot().active, 0);
});
