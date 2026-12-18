import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { Pool } from './pool.mjs';

test('three tasks overlap but the editor remains exclusive and FIFO', async () => {
  const pool = new Pool({ limit: 3, capacity: { editor: 1 } });
  const started = [];
  const entered = [];
  const gate = Promise.withResolvers();
  let editing = false;
  let active = 0;
  const ids = [1, 2, 3, 4, 5, 6];
  const jobs = ids.map((id) => pool.run(async ({ withResource }) => {
    started.push(id);
    assert.ok(++active <= 3);
    const result = await withResource('editor', async () => {
      entered.push(id);
      assert.equal(editing, false);
      editing = true;
      await gate.promise;
      await setImmediate();
      editing = false;
      return id;
    });
    active--;
    return result;
  }));
  await setImmediate();
  assert.deepEqual(started, [1, 2, 3]);
  assert.deepEqual(entered, [1]);
  gate.resolve();
  assert.deepEqual(await Promise.all(jobs), ids);
  assert.deepEqual(started, ids);
  assert.deepEqual(entered, ids);
  assert.equal(pool.peak, 3);
  assert.equal(pool.peakFor('editor'), 1);
});

test('exceptions release both resource and task slots for queued work', async () => {
  const pool = new Pool({ limit: 2, capacity: { editor: 1 } });
  const run = (work) => pool.run(({ withResource }) => withResource('editor', work));
  const failed = run(async () => {
    await setImmediate();
    throw new Error('interrupted');
  });
  const crashed = run(() => { throw new Error('crashed'); });
  const recovered = run(() => 42);
  await assert.rejects(failed, /interrupted/);
  await assert.rejects(crashed, /crashed/);
  assert.equal(await recovered, 42);
  await assert.rejects(pool.run(({ withResource }) => withResource('typo', () => {})), /Unknown resource/);
});

test('three workers compete for one in-memory ticket, only the winner submits', async (t) => {
  const db = new Store(':memory:');
  t.after(() => db.close());
  const project = db.createProject({ name: 'Pool test' }).id;
  const ticket = db.create({ project, title: '相机', description: '验证相机视野' });
  const pool = new Pool({ limit: 3, capacity: { editor: 1 } });
  const claims = await Promise.all(['a', 'b', 'c'].map((actor) => pool.run(async ({ withResource }) => {
    await setImmediate();
    const claim = db.claimNext({ project, actor });
    if (!claim) return null;
    await withResource('editor', () => setImmediate());
    db.action(claim.id, 'submit', { actor, token: claim.token, text: '模拟结果', verification: '模拟验证' });
    return claim.id;
  })));
  assert.deepEqual(claims.filter((id) => id !== null), [ticket.id]);
  assert.equal(db.get(ticket.id).status, 'review');
  assert.equal(pool.peak, 3);
});
