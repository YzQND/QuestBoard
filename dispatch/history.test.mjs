import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { history, recycleOutcome } from './history.mjs';

test('retry keeps verified archive paths, stops on partial deletion and bounds transient failures', () => {
  const failed = { state: 'skipped', reason: 'busy', retryable: true };
  const first = { archive: 'archive/first', archived: 4, archiveBytes: 100 };
  let receipt = recycleOutcome(undefined, { ...failed, ...first }, 1000);
  assert.equal(receipt.retryAt, 6000);
  for (const ms of [15000, 45000]) {
    receipt = recycleOutcome(receipt, failed, 1000);
    assert.equal(receipt.retryAt, 1000 + ms);
  }
  assert.equal(recycleOutcome(receipt, failed, 1000).state, 'skipped');
  assert.equal(recycleOutcome(null, { ...failed, removed: 1 }, 1000).state, 'skipped');
  const later = { archive: 'archive/next', archived: 1, archiveBytes: 50 };
  const next = recycleOutcome(receipt, { state: 'done', ...later }, 2000);
  assert.deepEqual(next.copies, [first, later]);
  assert.deepEqual(recycleOutcome(next, { state: 'done' }, 3000).copies, [first, later]);
});

test('retention uses each exact acceptance, even beyond the recent list, and never borrows a later acceptance', t => {
  let now = 1000000;
  const store = new Store(':memory:', () => ++now);
  t.after(() => store.close());
  const project = store.createProject({ name: 'History' }).id;
  const cwd = '/synthetic-ledger';
  store.control(q => q.save(project, { engine: 'generic', cwd, isolated: true, mode: 'manual',
    gitCommit: true, provider: 'demo', model: '' }));
  const { id } = store.create({ title: 'Many deliveries', description: 'history', project });
  const load = () => store.control(q => history({}, q, project, cwd).items);
  const actor = 'Reviewer';
  for (let i = 1; i <= 28; i++) {
    if (i > 1) store.action(id, 'reopen', { actor, text: 'next' });
    store.control((q, tx) => {
      const ticket = tx.detail(id);
      q.enqueue(ticket, { provider: 'demo', model: '', kind: 'once', paths: [], ue: false, cwd, isolated: true }, tx.now);
      const job = q.job(i);
      tx.take(job);
      tx.finish(job, 'ready', 'verified');
      q.update(job, 'review', '', tx.now, 'same-thread');
      q.versions.edit(q.versions.get(i), 'merged', { task: { name: 'job-' + i, path: 'dir-' + i },
        merged: 'after-' + i, plan: { target: 'before-' + i } }, tx.now);
    });
    if (i !== 2) store.action(id, 'accept', { actor });
  }
  const items = load();
  assert.equal(items.length, 28);
  assert.equal(items[27].job, 1);
  assert.ok(items[27].acceptedAt < items[0].acceptedAt);
  assert.equal(items[26].acceptedAt, undefined);
  assert.equal(items[26].dueAt, undefined);
  assert.equal(items[27].dueAt, items[27].acceptedAt + 3 * 86400000);
  store.control(q => q.versions.saveRetention(project, { autoRecycle: false, retentionDays: 0 }));
  assert.ok(load().every(v => v.dueAt === undefined));
  store.control(q => q.versions.saveRetention(project, { autoRecycle: true, retentionDays: 0 }));
  store.action(id, 'reopen', { actor, text: 'working' });
  assert.ok(load().every(v => !v.canUndo && v.dueAt === undefined));
});
