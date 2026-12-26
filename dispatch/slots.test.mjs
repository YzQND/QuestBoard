import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { Center } from './center.mjs';
import { breakCycle } from './scheduling.mjs';

// Drive only the transactional state transitions. No provider, file access,
// running scheduler, real database or worktree is needed for these cases.
function setup(t, limit = 1, now) {
  const store = new Store(':memory:', now);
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
  return { store, project, enqueue, start, submit, config, workshop: center.workshop, snapshot: () => center.snapshot(project) };
}

// Run the same transitions as the Git worker without touching a checkout.
function receipts(t) {
  const ctx = setup(t, 5, () => 12000);
  const { store, project, config, start, submit, workshop } = ctx;
  const create = title => store.create({ project, title, description: title }).id;
  const dispatch = (ticket, options = {}) => store.control((q, tx) => {
    q.enqueue(tx.detail(ticket), { ...config, ...options }, tx.now);
    return q.versions.latest(ticket).job;
  });
  const patch = (id, state, fields) => store.control((q, tx) =>
    q.versions.edit(q.versions.get(id), state, fields, tx.now));
  const merge = (ticket, merged, fields = {}, options) => {
    const id = dispatch(ticket, options);
    start(id);
    submit(id);
    return patch(id, 'merged', { task: { targetBranch: 'main' }, merged, ...fields });
  };
  const review = (ticket, dependsOn, head) => {
    const id = dispatch(ticket, { dependsOn });
    start(id);
    const v = patch(id, 'editing', { task: { targetBranch: 'main', head } });
    const requirements = store.control(q => q.versions.reviewInputs(v));
    return () => store.control((q, tx) => {
      const job = q.job(id);
      const result = { result: '检查完成', verification: '无文件变更' };
      workshop.record(q, tx, job, result, { git: { assets: [] }, tip: head, files: [], requirements });
      tx.finish(job, result.result, result.verification);
      q.update(job, 'review', '', tx.now);
    });
  };
  const reopen = ticket => store.action(ticket, 'reopen', { actor: '制作人', text: '调整' });
  const receipt = ticket => store.control(q => q.versions.prerequisite(ticket)?.commitId);
  return { ...ctx, create, dispatch, patch, merge, review, reopen, receipt };
}

test('no-change reviews recheck inputs at submission, acceptance and downstream publication', t => {
  const { store, create, dispatch, merge, review, reopen, receipt } = receipts(t);
  const a = create('前置'), b = create('只读检查'), c = create('再次检查'), d = create('后续实现');
  merge(a, 'C1');
  review(b, [a], 'C2')();
  assert.equal(receipt(b), 'C2');
  const finish = review(c, [b], 'C3');
  const id = dispatch(d, { dependsOn: [b] });
  store.control((q, tx) => q.update(q.job(id), 'starting', '', tx.now));
  assert.throws(() => reopen(a), /后续需求正在启动或合入/);
  store.control((q, tx) => q.update(q.job(id), 'running', '', tx.now));
  reopen(a);
  assert.throws(finish, /前置需求/);
  assert.equal(store.get(c).status, 'active');
  assert.equal(receipt(b), undefined);
  assert.throws(() => store.action(b, 'accept', { actor: '制作人' }), /重新验证/);
  assert.throws(() => dispatch(a, { dependsOn: [b] }), /循环/);
  merge(a, 'C4');
  assert.equal(receipt(b), undefined);
});

test('fresh and resumed dispatch retain the last delivered inputs until explicitly cleared', t => {
  const { store, create, merge, review, dispatch, reopen, snapshot } = receipts(t);
  const a = create('上游'), b = create('检查'), c = create('下游'), d = create('实现');
  merge(a, 'C1');
  review(b, [a], 'C1')();
  merge(d, 'C2', {}, { dependsOn: [a] });
  dispatch(c, { dependsOn: [b] });
  reopen(a);
  reopen(b);
  reopen(d);
  for (const id of [b, d]) assert.deepEqual(snapshot().available.find(t => t.id === id).dependsOn, [a]);
  const prior = snapshot().jobs.find(j => j.ticket === b);
  const wait = ticket => snapshot().jobs.find(j => j.ticket === ticket && j.status === 'queued').waitingFor;
  const resumed = dispatch(b, { resumeFrom: prior.id });
  dispatch(d);
  assert.deepEqual(wait(b), [a]);
  assert.deepEqual(wait(d), [a]);
  assert.deepEqual(wait(c), [b]);
  store.control((q, tx) => q.update(q.job(resumed), 'canceled', '', tx.now));
  assert.deepEqual(snapshot().available.find(t => t.id === b).dependsOn, [a]);
  dispatch(b, { dependsOn: [] });
  assert.deepEqual(wait(b), []);
  assert.deepEqual(wait(c), [b]);
});

test('new prerequisites use the original ticket while legacy repair IDs track its current delivery', t => {
  const { store, project, create, merge, review, dispatch, reopen, receipt, snapshot } = receipts(t);
  const a = create('原单'), r = create('合并修复'), b = create('旧检查'), c = create('旧派发'), d = create('新派发');
  const source = merge(a, 'C1');
  merge(r, 'C1', { repair: { job: source.job, ticket: a } });
  review(b, [r], 'C1')();
  const legacy = dispatch(c, { dependsOn: [r] });
  store.control(q => q.db.prepare('INSERT INTO repairs VALUES(?,?)').run(r, source.job));
  assert.ok(!snapshot().prerequisites.some(t => t.id === r));
  const fresh = dispatch(d, { dependsOn: [r, a] });
  assert.deepEqual(store.control(q => q.job(fresh).dependsOn), [a]);
  assert.deepEqual(store.control(q => q.versions.dependencyGraph(project).get(r)), [a]);
  assert.equal(receipt(b), 'C1');
  reopen(a);
  assert.equal(receipt(r), undefined);
  assert.equal(receipt(b), undefined);
  assert.deepEqual(snapshot().jobs.find(j => j.id === legacy).waitingFor, [r]);
  assert.throws(() => dispatch(a, { dependsOn: [c] }), /循环/);
  merge(a, 'C2');
  assert.equal(receipt(r), 'C2');
  assert.equal(receipt(b), undefined);
  assert.deepEqual(snapshot().jobs.find(j => j.id === legacy).waitingFor, []);
});

test('external or deleted inputs cannot be selected and existing waiters explain how to recover', t => {
  const { store, project, create, dispatch, snapshot } = receipts(t);
  const external = store.create({ project, title: '外部制作', description: '外部', provider: 'mcp.art' }).id;
  const a = create('制作人'), b = create('后续'), c = create('待删除'), d = create('关联任务');
  const offered = id => snapshot().prerequisites.some(t => t.id === id);
  assert.ok(!offered(external));
  assert.throws(() => dispatch(b, { dependsOn: [external] }), /前置需求/);
  const job = dispatch(b, { dependsOn: [a] });
  const actor = '制作人';
  const { token } = store.action(a, 'claim', { actor });
  assert.ok(!offered(a));
  store.action(a, 'submit', { actor, token, text: '人工完成' });
  store.action(a, 'accept', { actor });
  assert.match(snapshot().jobs.find(j => j.id === job).reason, /没有可用的独立交付/);
  const affected = dispatch(d, { dependsOn: [c] });
  store.action(c, 'delete', { actor, revision: store.get(c).revision });
  const pending = snapshot().jobs.find(j => j.id === affected);
  assert.match(pending.reason, /已删除/);
  assert.deepEqual(pending.waitingFor, [c]);
});

test('interrupted and externally applied deliveries keep their exact upstream reviews until reconciled', t => {
  const { store, project, create, merge, dispatch, review, start, submit, patch, reopen } = receipts(t);
  const a = create('原需求'), repair = create('合并修复'), b = create('只读检查'), c = create('中断合入');
  const first = merge(a, 'C1');
  merge(repair, 'C1', { repair: { job: first.job, ticket: a } });
  review(b, [repair], 'C2')();
  const id = dispatch(c, { dependsOn: [b] });
  start(id);
  submit(id);
  const barriers = () => store.control(q => q.versions.startBarriers(project));
  patch(id, 'passed', { interrupted: true });
  assert.deepEqual(barriers(), [c]);
  assert.throws(() => reopen(b), /后续需求正在启动或合入/);
  patch(id, 'ready', { interrupted: false, plan: { externalHead: 'C3' } });
  assert.deepEqual(barriers(), [c]);
  assert.throws(() => reopen(repair), /后续需求正在启动或合入/);
  assert.throws(() => store.control(q => q.versions.guardInputs(a)), /后续需求正在启动或合入/);
  patch(id, 'merged', { merged: 'C3' });
  assert.deepEqual(barriers(), []);
  reopen(b);
});

test('legacy reviews recheck prerequisites on acceptance but allow standalone reviews without a task', t => {
  const { store, create, merge, review, reopen, patch } = receipts(t);
  const a = create('原需求'), b = create('旧版验证'), standalone = create('旧版只读');
  merge(a, 'C1');
  const legacy = (ticket, inputs, fields) => {
    review(ticket, inputs, 'C1')();
    const { job } = store.control(q => q.db.prepare("SELECT job FROM versions WHERE ticket=? AND state='empty'").get(ticket));
    patch(job, 'empty', { verified: undefined, ...fields });
  };
  legacy(b, [a]);
  legacy(standalone, [], { task: undefined });
  reopen(a);
  assert.throws(() => store.action(b, 'accept', { actor: '制作人' }), /重新验证/);
  assert.equal(store.action(standalone, 'accept', { actor: '制作人' }).status, 'done');
});

test('a later no-change review cannot hide an undo, and history actions are not prerequisites', t => {
  const { create, merge, review, reopen, patch, receipt, snapshot } = receipts(t);
  const a = create('代码'), undo = create('撤销');
  const first = merge(a, 'C1');
  reopen(a);
  review(a, [], 'C2')();
  assert.equal(receipt(a), 'C2');
  const reversal = merge(undo, 'C3', { operation: { kind: 'undo', ticket: a, jobs: [first.job] } }, { kind: 'history' });
  patch(first.job, 'merged', { undoneBy: reversal.job });
  assert.equal(receipt(a), undefined);
  assert.equal(receipt(undo), undefined);
  assert.ok(!snapshot().prerequisites.some(row => row.id === undo));
  reopen(undo);
  assert.ok(!snapshot().prerequisites.some(row => row.id === undo));
});

test('an undo rework can pass its own failed build, but still waits for unrelated builds', t => {
  const { create, merge, dispatch, patch, reopen, snapshot } = receipts(t);
  const undo = create('系统撤销'), other = create('另一个编译'), next = create('新需求');
  merge(undo, 'C1', { operation: { kind: 'undo', ticket: 42, jobs: [1] }, buildPending: true }, { kind: 'history' });
  const blocker = merge(other, 'C2', { buildPending: true });
  reopen(undo);
  dispatch(undo);
  dispatch(next);
  const waiting = ticket => snapshot().jobs.find(j => j.ticket === ticket && j.status === 'queued').waitingFor;
  assert.deepEqual(waiting(undo), [other]);
  patch(blocker.job, 'merged', { buildPending: false });
  assert.deepEqual(waiting(undo), []);
  assert.deepEqual(waiting(next), [undo]);
  assert.equal(snapshot().active, 0);
});

test('a pending repair inherits dependencies before dispatch and validates the final graph', t => {
  const { store, create, merge, dispatch, start, submit, patch, reopen } = receipts(t);
  const a = create('前置'), b = create('实现'), r = create('协调');
  merge(a, 'C1');
  const source = dispatch(b, { dependsOn: [a] });
  start(source);
  submit(source);
  patch(source, 'fixing', { task: { targetBranch: 'main' }, plan: {}, repairTicket: r });
  store.control(q => q.db.prepare('INSERT INTO repairs VALUES(?,?)').run(r, source));
  reopen(a);
  assert.throws(() => dispatch(a, { dependsOn: [r] }), /循环/);
  // Recreate an old queue with the reverse edge already recorded.
  patch(dispatch(a), 'editing', { dependsOn: [r] });
  assert.throws(() => dispatch(r), /循环/);
  assert.equal(store.control(q => q.has(r)), false);
});

test('a manual submission with the same actor and timestamp cannot inherit a Git receipt or session', t => {
  const { store, config, create, merge, reopen, receipt, snapshot } = receipts(t);
  const a = create('核验身份');
  const v = merge(a, 'C1');
  const actor = store.get(a).agent;
  reopen(a);
  const { token } = store.action(a, 'claim', { actor });
  store.action(a, 'submit', { actor, token, text: '人工交付' });
  assert.equal(receipt(a), undefined);
  assert.ok(!snapshot().prerequisites.some(row => row.id === a));
  reopen(a);
  assert.equal(store.control(q => q.previousDelivery(a, config)), undefined);
  assert.equal(store.control(q => q.reviewEvents(q.job(v.job)).at(-1).status), 'returned');
});

test('upgrading a legacy ledger links only unique submissions and preserves manual reviews', t => {
  const { store, create, merge, reopen } = receipts(t);
  const a = create('单次交付'), b = create('同名重复提交');
  merge(a, 'C1');
  merge(b, 'C2');
  const actor = store.get(b).agent;
  reopen(b);
  const { token } = store.action(b, 'claim', { actor });
  store.action(b, 'submit', { actor, token, text: '人工交付' });

  const db = store.control(q => q.db);
  db.exec('ALTER TABLE events DROP COLUMN job');
  const dir = mkdtempSync(join(tmpdir(), 'qb-submission-'));
  const file = join(dir, 'legacy.sqlite');
  db.prepare('VACUUM INTO ?').run(file);
  const migrated = new Store(file);
  t.after(() => { migrated.close(); unlinkSync(file); rmdirSync(dir); });
  migrated.control(q => {
    assert.equal(q.versions.prerequisite(a).commitId, 'C1');
    assert.equal(q.versions.prerequisite(b), undefined);
    assert.equal(q.db.prepare("SELECT count(job) AS n FROM events WHERE ticket=? AND action='submit'").get(b).n, 0);
  });
});

test('a repair follows the original undo and the successful redo build when used as a prerequisite', t => {
  const { store, enqueue, start, submit } = setup(t, 3);
  const source = enqueue('原需求'), repair = enqueue('合并修复'), redo = enqueue('恢复');
  for (const id of [source, repair, redo]) { start(id); submit(id); }
  store.control((q, tx) => {
    const versions = q.versions;
    const patch = (id, data) => versions.edit(versions.get(id), 'merged', data, tx.now);
    const ticket = q.job(source).ticket;
    const related = [ticket, q.job(repair).ticket];
    const effective = () => related.map(id => versions.prerequisite(id)?.commitId);
    const task = { targetBranch: 'main' };
    patch(source, { task, merged: 'original' });
    patch(repair, { task, merged: 'original', repair: { job: source, ticket } });
    assert.deepEqual(effective(), ['original', 'original']);
    patch(source, { undoneBy: 42 });
    assert.deepEqual(effective(), [undefined, undefined]);
    patch(source, { undoneBy: null });
    patch(redo, { task, merged: 'restored', operation: { kind: 'redo', ticket, jobs: [source] }, buildPending: true });
    assert.deepEqual(effective(), [undefined, undefined]);
    patch(redo, { buildPending: false });
    assert.deepEqual(effective(), ['restored', 'restored']);
  });
});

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

test('three frozen dependants permit only the missing input to use idle capacity', t => {
  const { store, create, merge, reopen, dispatch, start, submit, patch, snapshot } = receipts(t);
  const a = create('前置');
  merge(a, 'A1');
  store.control(q => q.saveLimits({ limit: 3, ueLimit: 1 }));
  const dependants = ['B', 'C', 'D'].map(title => dispatch(create(title), { dependsOn: [a] }));
  for (const id of dependants) start(id);
  reopen(a);
  const next = dispatch(create('普通排队'));
  const prerequisite = dispatch(a);
  const reason = id => snapshot().jobs.find(j => j.id === id).reason;
  assert.match(reason(prerequisite), /名额已满/);
  for (const id of dependants) {
    submit(id);
    patch(id, 'blocked', { awaitingInputs: true });
  }
  assert.equal(snapshot().active, 3);
  assert.equal(snapshot().physical, 0);
  assert.match(reason(next), /名额已满/);
  assert.equal(reason(prerequisite), '');
  start(prerequisite);
  assert.equal(snapshot().physical, 1);
  assert.match(reason(next), /名额已满/);
  assert.equal(store.control(q => q.versions.next()), undefined);
  submit(prerequisite);
  patch(prerequisite, 'merged', { task: { targetBranch: 'main' }, merged: 'A2' });
  assert.ok(dependants.includes(store.control(q => q.versions.next()).job));
});

test('a returned job still waits for inherited inputs before reusing its checkout', t => {
  const { store, create, merge, reopen, dispatch, start, submit, snapshot } = receipts(t);
  const a = create('API'), b = create('UI');
  merge(a, 'A1');
  const job = dispatch(b, { dependsOn: [a] });
  start(job);
  submit(job);
  reopen(b);
  reopen(a);
  store.control(q => q.saveLimits({ limit: 1, ueLimit: 1 }));
  const redo = dispatch(b);
  const waiting = () => snapshot().jobs.find(j => j.id === redo).waitingFor;
  assert.deepEqual(waiting(), [a]);
  assert.equal(snapshot().active, 1);
  merge(a, 'A2');
  assert.deepEqual(waiting(), []);
});

test('a failed build can be diagnosed while its own prerequisite reopens without certifying old inputs', t => {
  const { store, create, merge, review, patch, reopen, receipt, dispatch, snapshot } = receipts(t);
  const a = create('前置'), b = create('失败的编译'), c = create('等待排查');
  merge(a, 'A1');
  const failed = merge(b, 'B1', { buildPending: true,
    verified: [{ ticket: a, branch: 'main', commitId: 'A1' }] }, { dependsOn: [a] });
  reopen(a);
  reopen(b);
  review(b, [], 'B1')();
  assert.equal(store.get(b).status, 'review');
  patch(failed.job, 'merged', { buildPending: false });
  assert.throws(() => store.action(b, 'accept', { actor: '制作人' }), /重新验证/);
  dispatch(c, { dependsOn: [b] });
  merge(a, 'A2');
  assert.equal(receipt(b), undefined);
  assert.deepEqual(snapshot().jobs.find(j => j.ticket === c).waitingFor, [b]);
  reopen(b);
  review(b, [a], 'A2')();
  assert.equal(receipt(b), 'A2');
});
