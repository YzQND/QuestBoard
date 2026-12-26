import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { Store } from '../src/store.mjs';
import { Center } from './center.mjs';
import { taskPrompt } from '../public/prompt.js';

const delivered = JSON.stringify({ status: 'review', result: '完成相机调整', verification: '通过取景测试' });

async function waitFor(condition) {
  const until = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > until) assert.fail('等待调度状态超时 ' + condition);
    await delay(10);
  }
}

// A turn cannot finish by itself. Each test decides when to release each worker.
async function fixture(t, mode = 'hybrid') {
  const cwd = mkdtempSync(join(tmpdir(), 'questboard-dispatch-'));
  const store = new Store(':memory:');
  const project = store.createProject({ name: '隔离工程' }).id;
  const turns = [];
  const connections = [];
  const driver = {
    name: 'Stub', resume: true, link: id => 'https://example.org/' + id,
    async catalog() { return { models: [{ id: 'test-model', efforts: [] }] }; },
    async create(options) {
      connections.push(options);
      if (driver.error) throw driver.error;
      let current;
      function session({ id = 'session-' + connections.length }) {
        return {
          id,
          async run(prompt, emit, images) {
            current = Promise.withResolvers();
            const tools = Object.fromEntries(options.tools.map(tool => [tool.name, tool.call]));
            const task = driver.skipRead ? null : JSON.parse((await tools.questboard_read({})).text);
            turns.push({
              id, prompt, images, task, tools, emit, instructions: [],
              finish: (answer = delivered) => current.resolve({ status: 'completed', answer }),
            });
            emit('start', '开始隔离测试');
            return current.promise;
          },
          async steer(text) { turns.findLast(turn => turn.id === id).instructions.push(text); },
          async interrupt() { current.resolve({ status: 'interrupted', answer: '' }); },
        };
      }
      return { open: session, resume: session, async close() {} };
    },
  };
  const center = new Center(store, new Map([['stub', driver]]));
  center.start();
  t.after(async () => {
    await center.close();
    store.close();
    rmdirSync(cwd);
  });
  const command = async (action, body = {}) => center.command('/api/center/' + action, { project, ...body });
  await command('settings', { cwd, mode, provider: 'stub', model: 'test-model' });
  const create = (title, priority = 'P2') => store.create({ project, title, priority, description: '隔离测试' });
  const enqueue = (ticket, paths = [], ue = false, kind = 'auto') =>
    command('dispatch', { ticket: ticket.id, revision: ticket.revision, kind, paths, ue });
  const snapshot = () => center.snapshot(project);
  const job = ticket => snapshot().jobs.find(j => j.ticket === ticket.id);
  const act = (ticket, action, text) => command('jobs/' + job(ticket).id + '/' + action, { text });
  return { center, store, project, driver, turns, connections, create, command, enqueue, snapshot, job, act };
}

test('only authorized tickets run, manual mode rejects mixed queue and stale revisions', async t => {
  const { store, project, create, command, enqueue, snapshot, turns, connections, job } = await fixture(t, 'manual');
  const other = create('未经授权', 'P0');
  const ticket = create('单次执行');
  assert.equal(snapshot().paused, true);
  await assert.rejects(enqueue(ticket));
  await assert.rejects(enqueue({ ...ticket, revision: 99 }, [], false, 'once'));
  await enqueue(ticket, [], false, 'once');
  await assert.rejects(enqueue(ticket, [], false, 'once'));
  assert.equal(job(ticket).status, 'queued');
  assert.equal(connections.length, 0);
  assert.throws(() => store.action(ticket.id, 'claim', { actor: 'manual' }), { status: 409 });
  assert.deepEqual(snapshot().available.map(row => row.id), [other.id]);
  await command('start');
  await waitFor(() => turns.length === 1);
  assert.equal(connections[0].model, 'test-model');
  const guide = fileURLToPath(new URL('../QuestBoardForAgent.md', import.meta.url));
  assert.equal(turns[0].prompt, taskPrompt({ project, name: '隔离工程', ticket: ticket.id, guide }));
  assert.doesNotMatch(turns[0].prompt, /单次执行|未经授权|隔离测试|review|resources/);
  assert.equal(turns[0].task.title, '单次执行');
  assert.equal(turns[0].task.grant.exclusive, true);
  assert.equal(store.claimNext({ project, actor: 'manual' }), null);
  turns[0].finish();
  await waitFor(() => job(ticket).status === 'review');
  assert.equal(store.get(ticket.id).verification, '通过取景测试');
  assert.equal(store.get(other.id).status, 'open');
  assert.equal(turns.length, 1);
});

test('pending authorizations block deletion and a deleted ticket cannot be redispatched', async t => {
  const { store, center, create, enqueue, snapshot, job, act } = await fixture(t);
  const ticket = create('重复任务');
  const remove = () => store.action(ticket.id, 'delete', {
    actor: '制作人', revision: store.get(ticket.id).revision,
  });
  await enqueue(ticket);
  const id = job(ticket).id;
  assert.throws(remove, { status: 409 });
  await act(ticket, 'cancel');
  const stale = store.get(ticket.id);
  remove();
  assert.equal(snapshot().available.length, 0);
  assert.equal(snapshot().jobs.length, 0);
  assert.throws(() => center.events(id), { status: 404 });
  await assert.rejects(enqueue(stale), { status: 404 });
});

test('a revised problem stays visible to the next agent beyond the first page of history', async t => {
  const { store, create, enqueue, command, turns, job } = await fixture(t);
  const ticket = create('再次交付');
  const act = (name, body) => store.action(ticket.id, name, { actor: '制作人', ...body });
  act('submit', { token: act('claim').token, text: '第一版' });
  const data = await sharp({ create: { width: 15, height: 12, channels: 3, background: 'green' } }).png().toBuffer();
  const ref = { name: '湖岸.png', mime: 'image/png', data };
  const { revision } = act('reopen', { text: '旧描述', images: [ref] });
  act('edit', { revision, reopenReason: '当前问题', imageTarget: 'reopen', images: [{ ...ref, name: '雪山.png' }] });
  for (let i = 0; i < 10; i++) act('comment', { text: '补充' + i });
  await enqueue(store.get(ticket.id));
  await command('start');
  await waitFor(() => turns.length === 1);
  assert.equal(turns[0].task.reopenReason, '当前问题');
  assert.deepEqual(turns[0].task.images, []);
  assert.deepEqual(turns[0].task.reopenImages.map(i => i.name), ['湖岸.png', '雪山.png']);
  assert.ok(!turns[0].task.events.some(e => e.action === 'reopen'));
  const preview = await turns[0].tools.questboard_image({ id: turns[0].task.reopenImages[1].id });
  assert.ok(preview.image.startsWith('data:image/webp;base64,'));
  assert.equal(turns[0].task.description, ticket.description);
  assert.ok(turns[0].task.before);
  turns[0].finish();
  await waitFor(() => job(ticket).status === 'review');
});

test('agent delivery stores local image bytes with the submit event and allows the next round to view them', async t => {
  const { create, store, enqueue, command, turns, connections, job } = await fixture(t);
  const ticket = create('图片交付');
  await enqueue(ticket);
  await command('start');
  await waitFor(() => turns.length === 1);
  assert.equal(turns[0].task.grant.maxReviewImages, 6);
  const data = await sharp({ create: { width: 20, height: 30, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const file = join(connections[0].cwd, '湖 边.jpg');
  writeFileSync(file, data);
  try {
    turns[0].finish(JSON.stringify({ ...JSON.parse(delivered), images: ['湖 边.jpg'] }));
    await waitFor(() => job(ticket).status === 'review');
  } finally { unlinkSync(file); }
  const saved = store.get(ticket.id);
  assert.deepEqual(saved.images, []);
  assert.equal(saved.imageCount, 1);
  const submit = saved.events.at(-1);
  assert.equal(submit.action, 'submit');
  assert.equal(submit.images[0].name, '湖 边.jpg');
  const { id } = submit.images[0];
  assert.ok(data.equals(store.image(id).data));
  const next = store.action(ticket.id, 'reopen', { actor: '制作人', text: '微调色调' });
  await enqueue(next);
  await waitFor(() => turns.length === 2);
  assert.deepEqual(turns[1].task.reopenImages, []);
  assert.equal(turns[1].task.events.find(e => e.action === 'submit').images[0].id, id);
  assert.ok((await turns[1].tools.questboard_image({ id })).image);
  turns[1].finish();
  await waitFor(() => store.get(ticket.id).status === 'review');
});

test('an invalid delivery image preserves the grant for correction, without a partial submission', async t => {
  const { create, store, enqueue, command, turns, connections, job, act } = await fixture(t);
  const ticket = create('重新提交');
  await enqueue(ticket, ['notes']);
  await command('start');
  await waitFor(() => turns.length === 1);
  const file = join(connections[0].cwd, 'a.png');
  writeFileSync(file, await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer());
  try {
    const answer = images => JSON.stringify({ ...JSON.parse(delivered), images });
    turns[0].finish(answer(['a.png', '../foreign.png']));
    await waitFor(() => job(ticket).status === 'held');
    assert.match(job(ticket).reason, /第 2 张交付图片无效/);
    assert.equal(store.get(ticket.id).imageCount, 0);
    assert.equal(store.get(ticket.id).status, 'active');
    assert.equal(store.get(ticket.id).events.some(e => e.action === 'submit'), false);
    await act(ticket, 'resume', '修正图片清单');
    await waitFor(() => turns.length === 2);
    assert.equal(turns[1].id, turns[0].id);
    turns[1].finish(answer(['a.png']));
    await waitFor(() => job(ticket).status === 'review');
    assert.equal(store.get(ticket.id).imageCount, 1);
  } finally { unlinkSync(file); }
});

test('a continuation must match the latest delivery, ticket, workspace and provider', async t => {
  const { store, center, create, enqueue, command, snapshot, turns, job, act, driver } = await fixture(t);
  const ticket = create('原需求');
  const other = create('另一条需求');
  await enqueue(ticket);
  await command('start');
  await waitFor(() => turns.length === 1);
  turns[0].finish();
  await waitFor(() => job(ticket).status === 'review');
  await command('pause');
  const source = job(ticket).id;
  const action = (name, body) => store.action(ticket.id, name, { actor: '验收人', ...body });
  const offer = () => snapshot().available.find(row => row.id === ticket.id);
  const dispatch = (target = ticket, options = {}) => command('dispatch', {
    ticket: target.id, revision: store.get(target.id).revision, kind: 'once',
    paths: ['Source'], ue: false, resumeFrom: source, ...options,
  });
  const reopened = action('reopen', { text: '修订' });
  assert.equal(offer().resumeFrom, source);
  await assert.rejects(dispatch(other), { status: 409 });
  await assert.rejects(dispatch(ticket, { resumeFrom: 'session-1' }), { status: 400 });
  await assert.rejects(dispatch(ticket, { session: turns[0].id }), { status: 400 });
  action('comment', { text: '补充材料' });
  await assert.rejects(dispatch(ticket, { revision: reopened.revision }), { status: 409 });
  const config = snapshot().settings;
  const alternate = mkdtempSync(join(tmpdir(), 'qb-other-'));
  t.after(() => rmdirSync(alternate));
  await command('settings', { ...config, cwd: alternate });
  assert.equal(offer().resumeFrom, null);
  await assert.rejects(dispatch(), { status: 409 });
  center.providers.set('other', driver);
  await command('settings', { ...config, provider: 'other' });
  // A project's model preference no longer reroutes a ticket.
  assert.equal(offer().resumeFrom, source);
  await assert.rejects(dispatch(ticket, { provider: 'other' }), { status: 409 });
  await command('settings', config);
  driver.resume = false;
  assert.equal(offer().resumeFrom, null);
  await assert.rejects(dispatch(), { status: 409 });
  driver.resume = true;
  await dispatch();
  assert.equal(job(ticket).status, 'queued');
  assert.equal(job(ticket).link, '');
  await act(ticket, 'cancel');
  assert.equal(offer().resumeFrom, source);
  const { token } = action('claim');
  action('submit', { token, text: '手动交付' });
  action('reopen', { text: '最新交付来自人工' });
  assert.equal(offer().resumeFrom, null);
  await assert.rejects(dispatch(), { status: 409 });
  assert.equal(turns.length, 1);
});

test('a mismatched rework session never starts a turn or silently opens a new one', async t => {
  const { store, create, enqueue, command, snapshot, turns, job, driver } = await fixture(t);
  const ticket = create('恢复异常');
  await enqueue(ticket);
  await command('start');
  await waitFor(() => turns.length === 1);
  turns[0].finish();
  await waitFor(() => job(ticket).status === 'review');
  const source = job(ticket);
  const { revision } = store.action(ticket.id, 'reopen', { actor: '美术', text: '需要修改' });
  const make = driver.create;
  driver.create = async options => {
    const adapter = await make(options);
    return { ...adapter, resume: () => adapter.resume({ id: 'unrelated' }) };
  };
  await command('dispatch', {
    ticket: ticket.id, revision, kind: 'once', paths: ['Source'], ue: true, resumeFrom: source.id,
  });
  await waitFor(() => job(ticket).status === 'failed');
  assert.match(job(ticket).reason, /未能继续上次会话.*会话与授权不一致.*新建会话/);
  assert.equal(snapshot().active, 0);
  assert.equal(snapshot().ueActive, 0);
  assert.equal(snapshot().jobs[1].link, source.link);
  assert.equal(store.get(ticket.id).status, 'open');
  assert.equal(turns.length, 1);
  await enqueue(store.get(ticket.id));
  await waitFor(() => turns.length === 2);
  assert.notEqual(turns[1].id, turns[0].id);
  turns[1].finish();
  await waitFor(() => job(ticket).status === 'review');
});

test('history and timeline follow only the review of their own submission, including existing jobs', async t => {
  const store = new Store(':memory:', () => 12345); // event ids must disambiguate simultaneous transitions
  t.after(() => store.close());
  const project = store.createProject({ name: '历史记录' }).id;
  const { id } = store.create({ project, title: '足迹', description: '验收测试' });
  const action = (name, body) => store.action(id, name, { actor: '验收人', ...body });
  const deliver = (cancel = false) => store.control((q, tx) => {
    q.enqueue(tx.detail(id), { kind: 'once', paths: [], ue: false, provider: 'stub', model: '', cwd: tmpdir() }, tx.now);
    const [job] = q.current();
    if (cancel) return q.update(job, 'canceled', '已取消排队', tx.now);
    tx.take(job);
    tx.finish(job, '完成', '通过');
    q.update(job, 'review', '已提交至待验收', tx.now, 'history-' + job.id);
    return job.id;
  });
  deliver(true);
  const first = deliver();
  action('comment', { text: '已查看' });
  action('accept');
  const center = new Center(store);
  const history = () => center.snapshot(project).jobs;
  const states = () => history().map(job => job.status);
  const logs = job => center.events(job).events.map(event => event.text);
  const revision = store.get(id).revision;
  assert.deepEqual(states(), ['done', 'canceled']);
  assert.equal(history()[0].reason, '');
  assert.deepEqual(logs(first).slice(-2), ['已提交至待验收', '验收通过']);
  assert.equal(store.get(id).revision, revision);
  action('reopen', { text: '再次调整' });
  // An asynchronous steer may be acknowledged after review and reopen.
  store.control((q, tx) => {
    q.log(first, 'steer', '延迟确认', tx.now + 1);
    assert.equal(q.previousDelivery(id, { cwd: tmpdir() })?.id, first);
  });
  const second = deliver();
  assert.deepEqual(states(), ['review', 'reopened', 'canceled']);
  action('reopen', { text: '退回修改' });
  const { token } = action('claim');
  action('submit', { token, text: '人工修复', verification: '复测通过' });
  action('accept');
  assert.deepEqual(states(), ['returned', 'reopened', 'canceled']);
  assert.deepEqual(logs(first).slice(-3), ['验收通过', '验收后重新打开', '延迟确认']);
  assert.deepEqual(logs(second).slice(-2), ['已提交至待验收', '已退回修改']);
});

test('three independent turns, one UE lane, overlapping paths wait without blocking unrelated work', async t => {
  const { create, command, enqueue, snapshot, turns, job } = await fixture(t);
  const tickets = ['关卡', '地图', '编译', '相机', '音效', '界面'].map(title => create(title));
  const [level, map, build, camera, sound, ui] = tickets;
  await enqueue(level, ['Content/Maps'], true);
  await enqueue(map, ['content\\maps\\island.umap']);
  await enqueue(build, ['Source'], true);
  await enqueue(camera, ['Camera']);
  await enqueue(sound, ['Sound']);
  await enqueue(ui, ['UI']);
  await command('start');
  await waitFor(() => turns.length === 3);
  assert.deepEqual(tickets.filter(t => job(t).status === 'running'), [level, camera, sound]);
  assert.equal(snapshot().active, 3);
  assert.equal(snapshot().ueActive, 1);
  await command('pause');
  for (const turn of turns) turn.finish();
  await waitFor(() => snapshot().active === 0);
  assert.equal(turns.length, 3);
  await command('start');
  await waitFor(() => turns.length === 6);
  assert.deepEqual(tickets.filter(t => job(t).status === 'running'), [map, build, ui]);
  assert.equal(snapshot().ueActive, 1);
  for (const turn of turns.slice(3)) turn.finish();
  await waitFor(() => snapshot().jobs.every(row => row.status === 'review'));
});

test('interrupted turns retain locks and resume in the same session with new instructions', async t => {
  const { store, create, command, enqueue, turns, job, act } = await fixture(t);
  const first = create('角色');
  const second = create('角色材质');
  await enqueue(first);
  await enqueue(second);
  await command('start');
  await waitFor(() => turns.length === 1);
  await act(first, 'steer', '保留现有材质');
  assert.deepEqual(turns[0].instructions, ['保留现有材质']);
  await act(first, 'stop');
  await waitFor(() => job(first).status === 'held');
  assert.equal(store.get(first.id).status, 'active');
  assert.equal(job(second).status, 'queued');
  assert.ok(job(second).reason);
  await act(first, 'resume', '继续处理角色');
  await waitFor(() => turns.length === 2);
  assert.equal(turns[0].id, turns[1].id);
  assert.equal(turns[1].prompt, turns[0].prompt);
  assert.equal(turns[1].task.supplement, '继续处理角色');
  turns[1].finish();
  await waitFor(() => turns.length === 3);
  assert.equal(job(first).status, 'review');
  turns[2].finish('没有结构化验收信息');
  await waitFor(() => job(second).status === 'held');
  await act(second, 'handoff');
  assert.equal(store.get(second.id).status, 'open');
  assert.equal(job(second).status, 'handed');
  assert.ok(store.action(second.id, 'claim', { actor: 'manual' }).token);
});

test('lease renewal and comments preserve a live control, but never revive a previous runner', async t => {
  const { center, store, create, command, enqueue, turns, job, act, snapshot } = await fixture(t);
  const ticket = create('并发续租');
  await enqueue(ticket);
  await command('start');
  await waitFor(() => turns.length === 1);
  const { id, controlRevision } = job(ticket);
  const before = store.get(ticket.id).revision;
  store.action(ticket.id, 'comment', { actor: 'QA', text: '同一轮补充' });
  store.control((q, tx) => {
    q.db.prepare('UPDATE tickets SET leaseUntil=? WHERE id=?').run(tx.now + 1, ticket.id);
    tx.renew();
  });
  assert.equal(store.get(ticket.id).revision, before + 2);
  await command('jobs/' + id + '/stop', { controlRevision });
  await waitFor(() => job(ticket).status === 'held');
  await act(ticket, 'resume');
  await waitFor(() => turns.length === 2);
  const ack = Promise.withResolvers();
  center.runners.get(id).session.steer = () => ack.promise;
  const pending = act(ticket, 'steer', '旧指令');
  assert.equal(job(ticket).canStop, false);
  assert.equal(job(ticket).canSteer, false);
  turns[1].finish('暂停');
  await waitFor(() => job(ticket).status === 'held');
  await act(ticket, 'resume');
  await waitFor(() => turns.length === 3);
  const events = center.events(id), current = job(ticket);
  assert.ok(current.canStop && current.canSteer);
  turns[1].emit('error', '迟到的错误');
  ack.resolve();
  await pending;
  assert.deepEqual(center.events(id), events);
  assert.equal(job(ticket).updatedAt, current.updatedAt);
  assert.ok(!snapshot().paused);
  turns[2].finish();
  await waitFor(() => job(ticket).status === 'review');
});

test('controls from a previous turn cannot interrupt, steer, resume or release a reused session', async t => {
  const { create, command, enqueue, turns, job } = await fixture(t);
  const ticket = create('反复恢复');
  await enqueue(ticket);
  await command('start');
  await waitFor(() => turns.length === 1);
  const control = ({ id, controlRevision }, action) => command('jobs/' + id + '/' + action, { controlRevision, text: '说明' });
  const running = job(ticket);
  await control(running, 'stop');
  await waitFor(() => job(ticket).status === 'held');
  const held = job(ticket);
  await control(held, 'resume');
  await waitFor(() => turns.length === 2);
  assert.equal(turns[1].id, turns[0].id);
  await assert.rejects(control(running, 'steer'), { status: 409 });
  await assert.rejects(control(running, 'stop'), { status: 409 });
  assert.deepEqual(turns[1].instructions, []);
  await control(job(ticket), 'stop');
  await waitFor(() => job(ticket).status === 'held');
  await assert.rejects(control(held, 'resume'), { status: 409 });
  await assert.rejects(control(held, 'handoff'), { status: 409 });
  await control(job(ticket), 'handoff');
  assert.equal(job(ticket).status, 'handed');
});

test('existing manual lease blocks dispatch and cancel frees a queued ticket', async t => {
  const { store, create, command, enqueue, connections, job, act } = await fixture(t);
  const first = create('已手动领取');
  const second = create('等待工程');
  store.action(first.id, 'claim', { actor: 'manual' });
  await enqueue(second);
  await command('start');
  await waitFor(() => job(second).status === 'queued' && !!job(second).reason);
  assert.equal(connections.length, 0);
  await act(second, 'cancel');
  assert.equal(job(second).status, 'canceled');
  assert.equal(store.get(second.id).status, 'open');
  assert.equal(store.get(first.id).agent, 'manual');
});

test('subscription guard pauses dispatch and does not retry or advance the queue', async t => {
  const { create, command, enqueue, driver, connections, job, snapshot } = await fixture(t);
  driver.error = Object.assign(new Error('无法确认可用额度'), { pause: true, safe: true });
  const first = create('暂停');
  const second = create('后续');
  await enqueue(first, ['Source']);
  await enqueue(second, ['Content']);
  await command('start');
  await waitFor(() => connections.length > 0 && snapshot().paused);
  assert.ok(snapshot().reason);
  assert.equal(job(second).status, 'queued');
  assert.equal(connections.length, 1);
});

test('new feedback invalidates authorization and images are read on demand only for the active ticket', async t => {
  const { center, store, create, command, enqueue, connections, job, turns, act } = await fixture(t);
  const ticket = create('镜头校正');
  await enqueue(ticket);
  const data = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } })
    .png().toBuffer();
  store.action(ticket.id, 'comment', {
    actor: 'QA', text: '按新图调整', images: [{ name: 'frame.png', mime: 'image/png', data }],
  });
  await command('start');
  await waitFor(() => job(ticket).status === 'failed');
  assert.equal(connections.length, 0);
  await enqueue(store.get(ticket.id));
  await waitFor(() => turns.length === 1);
  const { prompt, images, task, tools } = turns[0];
  assert.doesNotMatch(prompt, /按新图调整|镜头校正|frame.png|;base64/);
  assert.equal(images, undefined);
  const latest = task.events.at(-1);
  assert.equal(latest.text, '按新图调整');
  const image = await tools.questboard_image({ id: latest.images[0].id });
  assert.ok(image.image.startsWith('data:image/webp;base64,'));
  const other = store.create({ project: ticket.project, title: '无关任务', description: '请勿读取',
    images: [{ name: 'private.png', mime: 'image/png', data }] });
  await assert.rejects(tools.questboard_image({ id: other.images[0].id }), {status:403});
  store.action(ticket.id, 'comment', { actor:'QA', text:'请再次刷新' });
  assert.equal(JSON.parse((await tools.questboard_read({})).text).events.at(-1).text, '请再次刷新');
  for (let i = 0; i < 8; i++) store.action(ticket.id, 'comment', { actor: 'QA', text: '补充 ' + i });
  const { before, events: recent } = JSON.parse((await tools.questboard_read({})).text);
  assert.equal(recent.length, 8);
  const older = JSON.parse((await tools.questboard_read({ before })).text);
  assert.equal(older.events.at(-1).text, '请再次刷新');
  assert.equal(older.before, null);
  await act(ticket, 'steer', 'Bearer example_test_only');
  const { events } = center.events(job(ticket).id);
  assert.ok(events.some(event => event.kind === 'steer'));
  assert.doesNotMatch(JSON.stringify(events), /example_test_only|;base64,/);
  turns[0].finish();
  await waitFor(() => job(ticket).status === 'review');
  await assert.rejects(tools.questboard_read({}), /此轮执行已结束/);
});

test('a driver cannot report delivery without reading the current assignment', async t => {
  const { create, driver, command, enqueue, turns, job } = await fixture(t);
  driver.skipRead = true;
  const ticket = create('不可盲交付');
  await enqueue(ticket);
  await command('start');
  await waitFor(() => turns.length === 1);
  turns[0].finish();
  await waitFor(() => job(ticket).status === 'held');
  assert.match(job(ticket).reason, /未读取/);
});

test('a driver cannot acquire a file lock or the UE lane without reading the current assignment', async t => {
  const { create, driver, command, turns, job, snapshot } = await fixture(t);
  driver.phases = true;
  driver.skipRead = true;
  const ticket = create('不可盲申请');
  await command('dispatch', { ticket: ticket.id, revision: ticket.revision, kind: 'auto', dynamic: true });
  await command('start');
  await waitFor(() => turns.length === 1);
  turns[0].finish(JSON.stringify({
    status: 'resources', paths: ['Source'], exclusive: false, ue: true, reason: '修改组件并运行验证',
  }));
  await waitFor(() => job(ticket).status === 'held');
  assert.match(job(ticket).reason, /未读取/);
  assert.deepEqual(job(ticket).paths, []);
  assert.equal(snapshot().ueActive, 0);
});
