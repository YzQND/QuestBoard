import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { Store } from './store.mjs';

const minute = 60_000;
const image = { name: '山谷.png', mime: 'image/png', data: Buffer.from('bytes') };

function fixture(t) {
  let now = 1000;
  const db = new Store(':memory:', () => now);
  t.after(() => db.close());
  const project = db.createProject({ name: 'Example' }).id;
  const create = (opts) => db.create({ project, title: '调整相机', description: '降低 FOV', ...opts });
  return {
    db,
    project,
    create,
    advance: (minutes) => {
      now += minutes * minute;
    },
  };
}

test('project separation, validation and filtered FIFO claim by priority', (t) => {
  const { db, project, create } = fixture(t);
  assert.throws(() => db.createProject({ name: ' EXAMPLE ' }), { status: 409 });
  const other = db.createProject({ name: '另一个项目' }).id;
  assert.equal(db.projects().length, 2);
  assert.throws(() => db.list({}), { status: 400 });
  assert.throws(() => create({ project: 404 }), { status: 404 });
  assert.throws(() => create({ priority: '高' }), { status: 400 });
  assert.throws(() => create({ title: '   ' }), { status: 400 });
  assert.throws(() => create({ description: '' }), { status: 400 });
  create({ priority: 'P0', project: other });
  const a = create({ priority: 'P3' });
  const b = create({ category: '程序' });
  const c = create({ priority: 'P0' });
  const d = create({ priority: 'P0' });
  assert.equal(db.list({ project, q: 'fov' }).length, 4);
  assert.equal(db.list({ project, q: '#' + d.id })[0].id, d.id);
  const next = (options) => db.claimNext({ project, actor: 'bot', ...options });
  assert.throws(() => next({ category: '' }), { status: 400 });
  assert.throws(() => next({ priority: false }), { status: 400 });
  assert.equal(next({ category: '程序' }).id, b.id);
  assert.equal(next({ priority: 'P1' }), null);
  assert.deepEqual([next().id, next().id, next().id], [c.id, d.id, a.id]);
  assert.equal(next(), null);
  assert.equal(db.list({ project, agent: 'bot', status: 'active', priority: 'P2' }).length, 1);
  assert.equal(db.list({ project: other })[0].status, 'open');
});

test('edits require matching revision, append images and keep original owner and project', (t) => {
  const { db, create, project } = fixture(t);
  const { id, revision } = create({ creator: '策划', images: [image] });
  const edit = { actor: 'QA', title: '相机', revision, images: [image], project: 99, creator: 'QA' };
  const changed = db.action(id, 'edit', edit);
  assert.equal(changed.creator, '策划');
  assert.equal(changed.project, project);
  assert.equal(changed.title, '相机');
  assert.equal(changed.images.length, 2);
  assert.equal(changed.imageCount, 2);
  assert.deepEqual(db.image(changed.images[0].id), { mime: image.mime, data: image.data });
  assert.throws(() => db.action(id, 'edit', edit), { status: 409 });
  assert.throws(() => db.action(id, 'edit', { actor: 'QA' }), { status: 409 });
  assert.throws(() => db.action(id, 'accept', { actor: 'QA' }), { status: 409 });
  assert.throws(() => db.action(id, 'delete', { actor: 'QA' }), { status: 400 });
  assert.throws(() => db.image(999), { status: 404 });
  assert.throws(() => db.get(999), { status: 404 });
  assert.deepEqual(db.get(id), changed);
});

test('only the current version of an unassigned ticket can be deleted, and its id stays retired', (t) => {
  const { db, project, create } = fixture(t);
  const actor = '制作人';
  const { id, revision, images } = create({ images: [image] });
  const remove = (revision) => db.action(id, 'delete', { actor, revision });
  const claim = db.action(id, 'claim', { actor });
  assert.throws(() => remove(claim.revision), { status: 409 });
  const review = db.action(id, 'submit', { actor, token: claim.token, text: '完成' });
  assert.throws(() => remove(review.revision), { status: 409 });
  const done = db.action(id, 'accept', { actor });
  assert.throws(() => remove(done.revision), { status: 409 });
  const open = db.action(id, 'reopen', { actor, text: '再检查' });
  assert.throws(() => remove(revision), { status: 409 });
  const version = db.version(project);
  assert.deepEqual(remove(open.revision), { id, deleted: true });
  assert.ok(db.version(project) > version);
  assert.deepEqual(db.list({ project }), []);
  assert.equal(db.claimNext({ project, actor }), null);
  assert.throws(() => db.get(id), { status: 404 });
  assert.throws(() => db.image(images[0].id), { status: 404 });
  assert.throws(() => db.action(id, 'comment', { actor, text: '迟到的评论' }), { status: 404 });
  assert.throws(() => db.action(id, 'claim', { actor }), { status: 404 });
  assert.throws(() => remove(open.revision), { status: 404 });
  assert.ok(create().id > id);
});

test('rework edits target only the latest return or reopen, independently of the original brief', (t) => {
  const { db, project, create } = fixture(t);
  const { id, description, revision } = create();
  const act = (action, fields) => db.action(id, action, { actor: 'QA', ...fields });
  const edit = (revision, reopenReason, fields) => act('edit', { revision, reopenReason, ...fields });
  assert.throws(() => edit(revision, '未退回'), { status: 409 });
  const deliver = () => act('submit', { token: act('claim').token, text: '已调整' });
  deliver();
  const returned = act('reopen', { text: '位置偏左', images: [image] });
  assert.equal(returned.reopenReason, '位置偏左');
  const first = edit(returned.revision, '位置偏右');
  assert.throws(() => edit(returned.revision, '并发修改'), { status: 409 });
  assert.throws(() => edit(first.revision, '  '), { status: 400 });
  assert.throws(() => edit(first.revision, '过长'.repeat(10001)), { status: 400 });
  assert.throws(() => edit(first.revision, '回滚', { title: '' }), { status: 400 });
  assert.deepEqual(db.get(id), first);
  const next = edit(first.revision, '  向右偏了两格  ');
  assert.equal(next.description, description);
  assert.equal(db.list({ project, q: '两格' })[0].reopenReason, '向右偏了两格');
  assert.deepEqual(db.list({ project, q: '偏左' }), []);
  const revised = act('edit', { revision: next.revision, description: '原需求修订' });
  assert.equal(revised.reopenReason, next.reopenReason);
  deliver();
  act('accept');
  const reopened = act('reopen', { text: '有抖动' });
  assert.deepEqual(reopened.reopenImages, []);
  const comment = act('comment', { text: '只在转弯时' });
  const addition = { imageTarget: 'reopen', images: [{ ...image, name: '左转.png' }] };
  assert.throws(() => edit(reopened.revision, '覆盖', addition), { status: 409 });
  assert.throws(() => edit(comment.revision, '无效', { ...addition, title: '' }), { status: 400 });
  assert.deepEqual(db.get(id).reopenImages, []);
  const second = edit(comment.revision, '转弯抖动', addition);
  const latest = edit(second.revision, '左转抖动');
  assert.equal(latest.description, '原需求修订');
  assert.equal(latest.commentCount, 1);
  const reasons = latest.events.filter(e => e.action === 'reopen');
  assert.deepEqual(reasons.map(e => e.text), ['向右偏了两格', '左转抖动']);
  assert.deepEqual(reasons[0].images, returned.events.at(-1).images);
  assert.deepEqual(reasons[1].images.map(i => i.name), ['左转.png']);
  assert.deepEqual(latest.reopenImages, reasons[1].images);
  assert.deepEqual(latest.images, []);
  const taken = act('claim');
  assert.equal(taken.reopenReason, '左转抖动');
  assert.throws(() => edit(taken.revision, '接单后'), { status: 409 });
});

test('only current lease can submit, retried work retains its earlier evidence', (t) => {
  const { db, project, create } = fixture(t);
  const { id } = create();
  const actor = 'agent';
  const first = db.action(id, 'claim', { actor });
  assert.throws(() => db.action(id, 'claim', { actor }), { status: 409 });
  assert.throws(() => db.action(id, 'edit', { actor, revision: first.revision }), { status: 409 });
  assert.throws(() => db.action(id, 'release', { actor }), { status: 403 });
  assert.equal(db.action(id, 'release', { actor, token: first.token }).status, 'open');
  const { token } = db.claimNext({ project, actor });
  assert.notEqual(first.token, token);
  const run = (action, params = {}) => db.action(id, action, { actor, token, ...params });
  for (const action of ['heartbeat', 'release', 'progress', 'submit']) {
    assert.throws(() => run(action, { token: first.token, text: 'a' }), { status: 403 });
    assert.throws(() => run(action, { actor: 'b', text: 'a' }), { status: 403 });
  }
  assert.throws(() => run('submit'), { status: 400 });
  const update = run('progress', { text: '准备中', images: [image] });
  const review = run('submit', { text: '已调整', verification: '已实测', images: [image] });
  assert.equal(review.result, '已调整');
  assert.equal(review.status, 'review');
  assert.equal(review.images.length, 0);
  assert.equal(review.imageCount, 2);
  assert.equal(review.events.at(-1).images.length, 1);
  assert.equal(review.events.at(-1).verification, review.verification);
  assert.throws(() => run('submit', { text: '重复提交' }), { status: 409 });
  assert.equal(db.action(id, 'comment', { actor: 'QA', images: [image] }).commentCount, 1);
  assert.equal(db.action(id, 'accept', { actor: 'QA' }).status, 'done');
  assert.throws(() => db.action(id, 'reopen', { actor: 'QA' }), { status: 400 });
  const reopened = db.action(id, 'reopen', { actor: 'QA', text: '修正镜头穿帮' });
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.agent, '');
  assert.equal(reopened.result, '');
  assert.equal(reopened.verification, '');
  assert.equal(reopened.events.find((e) => e.action === 'submit').text, review.result);
  assert.ok(!JSON.stringify([update, review, reopened, db.get(id), db.list({ project })]).includes(token));
});

test('bound manual claims lose credentials on expiry but keep the checkout until confirmed stopped', t => {
  const { db, create, advance, project } = fixture(t);
  db.control(q => q.save(project, { provider: 'demo', model: '', mode: 'manual', cwd: tmpdir(), engine: 'generic' }));
  const { id } = create();
  const actor = 'slow';
  const claim = db.claimNext({ project, actor });
  const release = revision => db.releaseExpired({ project, ticket: id, revision, actor: 'QA' });
  assert.throws(() => release(claim.revision), { status: 409 });
  advance(60);
  assert.throws(() => db.action(id, 'submit', { actor, token: claim.token, text: '迟到' }), { status: 403 });
  const expired = db.get(id);
  assert.equal(expired.status, 'active');
  assert.equal(expired.leaseUntil, null);
  create();
  assert.equal(db.claimNext({ project, actor: 'next' }), null);
  advance(61);
  assert.equal(db.get(id).revision, expired.revision);
  assert.throws(() => release(claim.revision), { status: 409 });
  release(expired.revision);
  assert.equal(db.get(id).status, 'open');
  assert.equal(db.claimNext({ project, actor: 'next' }).id, id);
  assert.throws(() => release(expired.revision), { status: 409 });
});

test('heartbeat and progress renew the lease, timeout returns work once', (t) => {
  const { db, create, advance, project } = fixture(t);
  const { id } = create();
  const actor = 'slow';
  const { token, leaseUntil } = db.claimNext({ project, actor });
  advance(59);
  assert.equal(db.action(id, 'heartbeat', { actor, token }).leaseUntil, leaseUntil + 59 * minute);
  advance(59);
  db.action(id, 'progress', { actor, token, text: '导入中' });
  advance(59);
  assert.equal(db.claimNext({ project, actor: 'fast' }), null);
  advance(1);
  assert.throws(() => db.action(id, 'submit', { actor, token, text: '迟到' }), { status: 409 });
  assert.equal(db.list({ project, status: 'open' })[0].id, id);
  const next = db.claimNext({ project, actor: 'fast' });
  assert.deepEqual(
    next.events.map((e) => e.action),
    ['create', 'claim', 'progress', 'expire', 'claim'],
  );
  assert.notEqual(next.token, token);
});

test('independent SQLite connections racing for one ticket yield exactly one owner after restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'questboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, 'test.sqlite');
  const original = new Store(path);
  const project = original.createProject({ name: '并发任务' }).id;
  const { id } = original.create({ project, title: '碰撞', description: '核实碰撞' });
  original.close();
  const claims = await Promise.all(
    Array.from({ length: 8 }, async (_, index) => {
      const worker = new Worker(
        `
      const { workerData, parentPort } = require('node:worker_threads');
      const db = new (require(workerData.module).Store)(workerData.path);
      const claim = db.claimNext({ project: workerData.project, actor: workerData.actor });
      db.close();
      parentPort.postMessage(claim);
    `,
        {
          eval: true,
          workerData: { module: import.meta.dirname + '/store.mjs', path, project, actor: 'bot-' + index },
        },
      );
      const [claim] = await once(worker, 'message');
      return claim;
    }),
  );
  const winners = claims.filter(Boolean);
  assert.equal(winners.length, 1);
  const reopened = new Store(path);
  assert.equal(reopened.get(id).agent, winners[0].agent);
  const submitted = reopened.action(id, 'submit', {
    actor: winners[0].agent,
    token: winners[0].token,
    text: '已核实',
  });
  assert.equal(submitted.status, 'review');
  reopened.close();
});
