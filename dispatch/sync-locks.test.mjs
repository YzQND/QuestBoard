import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { assetWait } from './versions.mjs';

const existing = 'Content/Old.umap';
const changed = 'Content/Paint.uasset';
const pending = 'Content/Sound.wav';
const submitted = 'Content/Delivered.uasset';
const free = 'Content/New.umap';
const uncertain = 'Content/Unconfirmed.fbx';
const paths = [existing, changed, pending, submitted, free, uncertain];
const base = { branch: 'questboard/test/1', head: '1'.repeat(40) };

// All grants deliberately use the same timestamp. An earlier lock owned by
// the same ticket must survive even when the new request mentions it again.
function exercise(t, run) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const project = store.createProject({ name: '工作区同步' }).id;
  const ticket = store.create({ project, title: '同步', description: '同步工作区' });
  const other = store.create({ project, title: '等待', description: '等待地图' });
  const cfg = { cwd: tmpdir(), mode: 'hybrid', provider: 'test', kind: 'once', model: '',
    isolated: true, engine: 'unreal', dynamic: true, ue: false, paths: [] };
  store.control((q, tx) => {
    q.save(project, cfg);
    q.enqueue(ticket, cfg, tx.now);
    const [start] = q.current();
    const id = start.id;
    tx.take(start);
    q.update(start, 'starting', '', tx.now);
    q.update(q.job(id), 'running', '', tx.now, 'session');
    const request = files => q.release(q.job(id), tx.now,
      { paths: files, exclusive: false, ue: true, reason: '申请地图' });
    request([existing]);
    q.grant(q.job(id), tx.now);
    q.update(q.job(id), 'running', '', tx.now);
    const task = { name: base.branch, head: base.head };
    q.versions.edit(q.versions.get(id), 'editing', { task, files: [submitted] }, tx.now);
    q.saveGit(id, { base, phase: 1, assets: [changed], pending: [
      [pending.toUpperCase(), 'recorded'], ['Source/A.cpp', 'overlap'],
    ] });
    request(paths);
    const grant = q.grant(q.job(id), tx.now);
    const job = q.job(id);
    const locks = () => q.versions.locks(project).map(lock => lock.path).sort();
    const waiter = { project, ticket: other.id, isolated: true, paths: [free.toLowerCase()] };
    assert.ok(assetWait(waiter, q.versions.allLocks()));
    run({ q, tx, job, grant, locks, waiter });
  });
}

test('failed sync releases only newly granted clean assets and wakes an unrelated waiter', t => {
  exercise(t, ({ q, tx, job, grant, locks, waiter }) => {
    const proof = [existing, changed, pending, submitted, free];
    assert.deepEqual(q.releaseSyncReservations(job, grant, tx.now, proof), [free]);
    assert.deepEqual(q.releaseSyncReservations(job, grant, tx.now, proof), []);
    q.release(job, tx.now);
    q.update(job, 'held', '同步失败', tx.now);
    assert.equal(assetWait(waiter, q.versions.allLocks()), '');
    assert.deepEqual(locks(), paths.filter(f => f !== free).sort());
    assert.ok(q.events(job.id).some(e => e.kind === 'resource' && e.text.includes('已释放本轮') && e.text.includes(free)));
    assert.equal(q.job(job.id).status, 'held');
    assert.equal(q.job(job.id).session, 'session');
    assert.equal(q.gitState(job.id).pending.length, 2);
  });
});

test('missing proof, stale phase, other ticket and resumed or running agents cannot release locks', t => {
  exercise(t, ({ q, tx, job, grant, locks }) => {
    const rollback = (token, proof) => q.releaseSyncReservations(job, token, tx.now, proof);
    for (const proof of [undefined, [], true, [free.toLowerCase()], ['Content']]) assert.deepEqual(rollback(grant, proof), []);
    for (const token of [undefined, { ...grant, phase: grant.phase - 1 }, { ...grant, ticket: job.ticket + 1 },
      { ...grant, job: job.id + 1 }, { ...grant, updated: -1 }]) assert.deepEqual(rollback(token, [free]), []);
    q.update(job, 'running', '', tx.now);
    assert.deepEqual(rollback(grant, [free]), []);
    q.update(q.job(job.id), 'held', '中断', tx.now);
    assert.deepEqual(rollback(grant, [free]), []);
    assert.deepEqual(locks(), [...paths].sort());
  });
});

test('changed checkout records or a replaced reservation keep the asset protected', t => {
  exercise(t, ({ q, tx, job, grant, locks }) => {
    const rollback = () => q.releaseSyncReservations(job, grant, tx.now, [free]);
    q.versions.keep(job.ticket, paths.filter(f => f !== free));
    q.versions.reserve({ ...job, paths: [free] }, tx.now + 1);
    assert.deepEqual(rollback(), []);
    const last = q.gitState(job.id);
    q.saveGit(job.id, { ...last, phase: job.phase });
    assert.deepEqual(q.releaseSyncReservations(job, grant, tx.now, [uncertain]), []);
    q.saveGit(job.id, { ...last, base: { ...base, head: '2'.repeat(40) } });
    assert.deepEqual(q.releaseSyncReservations(job, grant, tx.now, [uncertain]), []);
    assert.deepEqual(locks(), [...paths].sort());
  });
});
