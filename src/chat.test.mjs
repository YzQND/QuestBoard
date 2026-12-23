import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { Chat } from './chat.mjs';
import { ChatHistory } from './chat-history.mjs';
import { createServer } from './http.mjs';
import { publishRequested } from './chat-tools.mjs';
import { entries, readRef } from './chat-context.mjs';
import { Center } from '../dispatch/center.mjs';

const one = { title: '输入缓冲', description: '在动作末尾缓存输入', category: '程序', acceptance: '支持手柄' };
const two = { title: '输入反馈', description: '缓存成功时显示图标', category: 'UI', after: [1] };

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'qb-chat-'));
  const store = new Store(':memory:');
  const project = store.createProject({ name: 'Game' }).id;
  const other = store.createProject({ name: 'Other' }).id;
  store.control(q => q.save(project, { cwd, provider: 'local', model: '', mode: 'manual' }));
  const calls = [];
  const adapter = {
    name: 'Local', chat: true, resume: true,
    catalog: () => ({ models: [{ id: 'small', efforts: [{ id: 'low' }] }], defaultModel: 'small' }),
    async create(options) {
      const finished = Promise.withResolvers();
      const started = Promise.withResolvers();
      function open(policy) {
        const call = {
          policy, options, started: started.promise,
          tool: (name, args = {}) => options.tools.find(t => t.name === name).call(args),
          finish: answer => finished.resolve({ status: 'completed', answer }),
        };
        calls.push(call);
        return {
          id: 'private-remote-id',
          async run(text, emit, images, refs) {
            call.refs = refs;
            call.prompt = text;
            call.images = images;
            call.emit = emit;
            started.resolve();
            return finished.promise;
          },
          async interrupt() { finished.resolve({ status: 'interrupted' }); },
        };
      }
      return { open, resume: open, async close() {} };
    },
  };
  const providers = new Map([['local', adapter]]);
  const chat = new Chat(store, providers);
  const command = (action, data) => chat.command(action, { project, ...data });
  const send = async (prompt, body) => {
    const { id, turn } = command('send', { actor: '策划', provider: 'local', prompt, ...body });
    const task = chat.active.get(id);
    await new Promise(resolve => setImmediate(resolve));
    const call = calls.at(-1);
    await call.started;
    return { ...call, id, turn, done: task.done };
  };
  t.after(async () => {
    await chat.close();
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, store, project, other, providers, command, send, adapter };
}

test('discussion uses native file references, exposes only board tools and resumes without scheduling work', async t => {
  const { cwd, project, store, send, command } = setup(t);
  writeFileSync(join(cwd, 'agent.md'), 'No combat in town.');
  mkdirSync(join(cwd, 'Docs'));
  writeFileSync(join(cwd, 'Docs', 'Game.md'), 'Window=180ms');
  const ticket = store.create({ project, ...one });
  assert.match(command('context').auto.join(), /agent.md/);
  command('pin', { paths: ['Docs/Game.md'] });
  const call = await send('Discuss options', {
    paths: ['Docs'], tickets: [ticket.id], files: [{ name: 'guide.txt', text: 'A controller game' }], effort: 'low',
  });
  assert.equal(call.options.cwd, cwd);
  assert.equal(call.options.model, 'small');
  assert.equal(call.options.effort, 'low');
  assert.deepEqual(call.policy, { cwd, readOnly: false });
  assert.deepEqual(call.options.tools.map(t => t.name), ['list_tickets', 'get_ticket', 'draft_ticket', 'create_ticket']);
  assert.match(call.options.chat.instructions, /QuestBoardForProducer.md/);
  assert.ok(call.prompt.includes(one.title));
  assert.doesNotMatch(call.prompt, /No combat|180ms|controller game|QuestBoardForProducer|策划|在动作末尾缓存输入/);
  for (const path of call.refs) assert.ok(call.prompt.includes(path));
  assert.deepEqual(call.refs.slice(0, 3), ['Docs', 'Docs/Game.md', 'agent.md'].map(p => join(cwd, p)));
  assert.equal(readFileSync(call.refs.at(-1), 'utf8'), 'A controller game');
  assert.throws(() => command('send', { id: call.id, provider: 'local', actor: '策划', prompt: 'double' }), /正在回复/);
  call.emit('delta', 'OK');
  call.emit('message', 'OK');
  call.finish('OK');
  await call.done;
  writeFileSync(join(cwd, 'Docs', 'Game.md'), 'Window=200ms');
  const second = await send('Continue', { id: call.id });
  assert.equal(second.policy.id, 'private-remote-id');
  assert.deepEqual(second.refs, [join(cwd, 'Docs', 'Game.md')]);
  assert.equal(readFileSync(second.refs[0], 'utf8'), 'Window=200ms');
  assert.doesNotMatch(second.prompt, /200ms|No combat|Discuss options/);
  second.finish('Second');
  await second.done;
  const read = command('read', { id: call.id });
  assert.deepEqual(read.turns.map(t => t.answer), ['OK', 'Second']);
  assert.doesNotMatch(JSON.stringify(read), /private-remote-id|controller game/);
  assert.equal(store.list({ project }).length, 1);
  assert.deepEqual(store.control(q => q.current()), []);
});

test('pure mode sends the original text, resumes only its own session and skips automatic references on retry', async t => {
  const { cwd, store, project, send, command } = setup(t);
  writeFileSync(join(cwd, 'AGENTS.md'), 'Project instructions');
  const normal = await send('Start normally');
  assert.match(normal.options.chat.instructions, /draft_ticket/);
  normal.finish('Old discussion');
  await normal.done;
  const prompt = '  直接发布需求\n  - 保持缩进\n';
  const body = { actor: '策划', provider: 'local', prompt };
  assert.throws(() => command('send', { ...body, id: normal.id, pure: true }), /切换模式/);
  store.chats.pin(project, ['missing.md']);
  const first = await send(prompt, { pure: true });
  assert.deepEqual(first.options.chat, {});
  assert.deepEqual(first.options.tools.map(t => t.name), normal.options.tools.map(t => t.name));
  assert.deepEqual(first.policy, { cwd, readOnly: false });
  assert.equal(first.prompt, prompt);
  first.finish('First answer');
  await first.done;
  assert.deepEqual(command('read', first).turns[0].steps, []);
  assert.equal(command('list').find(c => c.id === first.id).pure, 1);
  assert.throws(() => command('send', { ...body, id: first.id, pure: false }), /切换模式/);
  const next = await send('再说一些', { id: first.id });
  assert.equal(next.policy.id, 'private-remote-id');
  assert.equal(next.prompt, '再说一些');
  next.finish('Second answer');
  await next.done;
  const retry = await send('', { id: first.id, retry: next.turn });
  assert.equal(retry.policy.id, undefined);
  assert.equal(retry.prompt, next.prompt);
  retry.finish('Third answer');
  await retry.done;
  assert.deepEqual(store.list({ project }), []);
});

test('pure mode can look up tickets and publish a pending draft without injecting it into the prompt', async t => {
  const { send, store, project, command, adapter } = setup(t);
  adapter.resume = false;
  const prior = store.create({ project, ...one });
  const draft = await send('先出草稿', { pure: true });
  assert.equal(JSON.parse(draft.tool('list_tickets').text)[0].id, prior.id);
  assert.equal(JSON.parse(draft.tool('get_ticket', { id: prior.id }).text).title, prior.title);
  draft.tool('draft_ticket', { tickets: [{ title: two.title, description: two.description }] });
  draft.finish('草稿已保存');
  await draft.done;
  assert.equal(store.list({ project }).length, 1);

  const prompt = '把刚才讨论的方案发到 QuestBoard';
  const next = await send(prompt, { id: draft.id });
  assert.equal(next.prompt, prompt);
  const { published } = JSON.parse(next.tool('create_ticket').text);
  next.finish('已发布');
  await next.done;
  assert.equal(store.get(published[0]).title, two.title);
  assert.deepEqual(store.control(q => q.current()), []);
  assert.throws(() => command('send', { id: draft.id, actor: '我', provider: 'local', retry: next.turn }), /重试/);
});

test('pure chats on a blank board use native resume without replaying a transcript', async t => {
  const { send, other } = setup(t);
  const first = await send('Remember 180', { project: other, pure: true });
  first.finish('OK');
  await first.done;
  const next = await send('How long?', { project: other, id: first.id, pure: true });
  assert.equal(next.policy.id, 'private-remote-id');
  assert.equal(next.prompt, 'How long?');
  assert.equal(first.options.cwd, next.options.cwd);
  next.finish('180');
  await next.done;
});

test('pure mode includes only explicitly chosen files, images and tickets', async t => {
  const { cwd, store, project, send, command } = setup(t);
  writeFileSync(join(cwd, 'agent.md'), 'Unrequested instructions');
  writeFileSync(join(cwd, 'selected.md'), 'Chosen document');
  const ticket = store.create({ project, ...one });
  const data = readFileSync(new URL('../sample/island.webp', import.meta.url));
  const call = await send('Discuss', { pure: true, paths: ['selected.md'], tickets: [ticket.id],
    files: [{ name: 'notes.txt', text: 'Chosen note' }], images: [{ name: 'map.webp', mime: 'image/webp', data }] });
  assert.doesNotMatch(call.prompt, /Chosen document|Chosen note/);
  const { images } = command('read', call).turns[0].inputs;
  assert.ok(call.prompt.includes(JSON.stringify(images)));
  assert.equal(call.refs[0], join(cwd, 'selected.md'));
  assert.equal(readFileSync(call.refs[1], 'utf8'), 'Chosen note');
  assert.ok(call.prompt.includes(one.title));
  assert.doesNotMatch(call.prompt, /QuestBoard|Unrequested|策划|chat_image|4327|UI language/);
  assert.deepEqual(call.images, ['data:image/webp;base64,' + data.toString('base64')]);
  call.finish('OK');
  await call.done;
  assert.deepEqual(command('read', call).turns[0].steps, []);
  const again = await send('', { id: call.id, retry: call.turn });
  assert.deepEqual(again.refs, call.refs);
  assert.deepEqual(again.images, call.images);
  again.finish('OK');
  await again.done;
  command('delete', call);
  assert.equal(existsSync(call.refs[1]), false);
  assert.ok(existsSync(call.refs[0]));
});

test('attachment copies survive a restart and retry without putting file bytes in history', t => {
  const root = mkdtempSync(join(tmpdir(), 'qb-uploads-'));
  const file = join(root, 'board.sqlite');
  let store = new Store(file);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const project = store.createProject({ name: 'Game' }).id;
  const inputs = { paths: [], tickets: [], images: [], files: [{ name: 'brief.txt', text: 'User notes' }] };
  const turn = { project, provider: 'codex', pure: false, model: '', effort: '', actor: '策划', prompt: 'Hello', inputs, images: [] };
  const { id } = store.chats.begin(turn, Date.now());
  store.close();
  store = new Store(file);
  const db = store.chats;
  const last = db.latest(id);
  const [upload] = last.inputs.files;
  assert.equal(upload.text, undefined);
  const path = join(root, 'chat-attachments', String(id), upload.key);
  assert.equal(readFileSync(path, 'utf8'), 'User notes');
  db.begin({ ...turn, id, inputs: last.inputs }, Date.now());
  assert.deepEqual(db.latest(id).inputs.files, [upload]);
  db.change(id, 'delete');
  assert.equal(existsSync(path), false);
});

test('existing chats keep their normal mode when the history database is upgraded', async t => {
  const { store, project, send } = setup(t);
  const first = await send('Old conversation');
  first.finish('Old reply');
  await first.done;
  const db = store.chats.db;
  db.exec('ALTER TABLE chats DROP COLUMN pure');
  const history = new ChatHistory(db);
  assert.equal(history.thread(project, first.id).pure, 0);
  assert.equal(history.messages(first.id)[0].answer, 'Old reply');
});

test('discussion cannot publish, revised draft batch publishes exactly once with suggested dependencies and images', async t => {
  const { store, project, command, send } = setup(t);
  const image = readFileSync(new URL('../sample/island.webp', import.meta.url));
  const call = await send('先讨论，别发布', { images: [{ name: 'a.webp', mime: 'image/webp', data: image }] });
  const { id, turn } = call;
  const photo = command('read', { id }).turns[0].inputs.images[0].id;
  const response = call.tool('create_ticket', { tickets: [{ ...one, imageIds: [photo] }, two] });
  assert.equal(JSON.parse(response.text).published, false);
  call.finish('Draft');
  await call.done;
  assert.deepEqual(store.list({ project }), []);
  const { cards } = command('read', { id }).turns[0];
  cards[0].priority = 'P1';
  command('edit', { id, turn, cards });
  const ids = command('publish', { id, turn, actor: '手动发布' });
  assert.throws(() => command('publish', { id, turn, actor: '再次点击' }), /已发布/);
  const rows = store.list({ project });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.find(t => t.id === ids[1]).origin, { chat: id, turn, suggested: [ids[0]] });
  const ticket = store.get(ids[0]);
  assert.equal(ticket.priority, 'P1');
  assert.equal(ticket.status, 'open');
  assert.equal(ticket.creator, '手动发布');
  assert.equal(ticket.provider, '');
  assert.deepEqual(store.image(ticket.images[0].id).data, image);
  command('delete', { id });
  assert.equal(store.get(ids[0]).origin, undefined);
  assert.equal(store.list({ project }).length, 2);
  assert.throws(() => command('image', { id, image: photo }), /找不到/);
});

test('direct publication uses current actor/project, deduplicates tool repeats and rejects replay', async t => {
  const { store, project, other, send, command } = setup(t);
  const call = await send('增加无敌模式，不扣生命值，直接发布需求。');
  const tickets = [{ ...one, project: other, provider: 'local', creator: 'Agent' }];
  const first = JSON.parse(call.tool('create_ticket', { tickets }).text);
  assert.deepEqual(JSON.parse(call.tool('create_ticket', { tickets }).text).published, first.published);
  call.finish('Done');
  await call.done;
  const rows = store.list({ project });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].creator, '策划');
  assert.equal(rows[0].provider, '');
  assert.equal(store.list({ project: other }).length, 0);
  assert.throws(() => command('send', { id: call.id, actor: '我', provider: 'local', retry: call.turn }), /重试/);
});

test('tools and UI keep project history and paths isolated', async t => {
  const { cwd, store, other, command, send } = setup(t);
  const otherTicket = store.create({ ...one, project: other });
  writeFileSync(join(cwd, '.env'), 'secret');
  linkSync(join(cwd, '.env'), join(cwd, 'linked.txt'));
  assert.ok(!entries(cwd).some(e => e.path === '.env'));
  for (const path of ['../escape.md', cwd, '.env', 'linked.txt']) assert.throws(() => readRef(cwd, path));
  assert.throws(() => command('pin', { paths: ['.env'] }));
  const c = await send('看看现有需求');
  assert.equal(JSON.parse(c.tool('list_tickets').text).length, 0);
  assert.ok(JSON.parse(c.tool('get_ticket', { id: otherTicket.id }).text).error);
  assert.ok(JSON.parse(c.tool('draft_ticket', { tickets: [{ ...one, dependsOn: [otherTicket.id] }] }).text).error);
  c.finish('Some notes');
  await c.done;
  const { id } = c;
  assert.throws(() => command('read', { project: other, id }), /找不到/);
  assert.throws(() => command('delete', { project: other, id }), /找不到/);
  command('rename', { id, value: 'Input' });
  command('archive', { id, value: true });
  assert.equal(command('list', { search: 'notes' })[0].archived, 1);
  assert.equal(command('list', { search: 'input' })[0].title, 'Input');
  assert.equal(command('list', { project: other }).length, 0);
});

test('stop blocks late publishing and regenerate creates a fresh discussion without authority to publish', async t => {
  const { send, command, store, project } = setup(t);
  const c = await send('直接发布');
  c.emit('delta', 'partial');
  command('stop', c);
  assert.throws(() => c.tool('create_ticket', { tickets: [one] }), /停止/);
  await c.done;
  assert.equal(command('read', c).turns[0].answer, 'partial');
  const next = await send('retry', { id: c.id, retry: c.turn });
  assert.equal(next.policy.id, undefined);
  assert.equal(JSON.parse(next.tool('create_ticket', { tickets: [one] }).text).published, false);
  next.finish('Draft');
  await next.done;
  assert.deepEqual(store.list({ project }), []);
});

test('invalid batch cannot leave partial work, earlier draft is superseded only by a valid revision', async t => {
  const { send, command, store, project } = setup(t);
  const c = await send('Preview');
  c.tool('draft_ticket', { tickets: [one] });
  c.finish('First');
  await c.done;
  const revised = await send('再拆成两条', { id: c.id });
  assert.ok(JSON.parse(revised.tool('draft_ticket', { tickets: [one, { ...two, after: [2] }] }).text).error);
  revised.tool('draft_ticket', { tickets: [one, two] });
  revised.finish('Revised');
  await revised.done;
  assert.throws(() => command('publish', { ...c, actor: '我' }), /更新/);
  const batch = store.chats.batch(c.id);
  batch.cards[1].imageIds = [900];
  store.chats.draft(batch.turn, batch.cards);
  assert.throws(() => command('publish', { ...revised, actor: '我' }), /图片/);
  assert.deepEqual(store.list({ project }), []);
});

test('native links carry large project files and same-name uploads without injecting their bodies', async t => {
  const { adapter, cwd, send, command, store, other } = setup(t);
  adapter.chat = { resourceLinks: true };
  writeFileSync(join(cwd, '设计 1.md'), 'z'.repeat(3 * 1024 * 1024));
  const bytes = Buffer.from([0, 12, 34, 255]);
  const images = [{ name: 'a.webp', mime: 'image/webp', data: readFileSync(new URL('../sample/island.webp', import.meta.url)) }];
  const c = await send('Test', { paths: ['设计 1.md'], images, files: [
    { name: 'report.pdf', data: bytes.toString('base64') }, { name: 'report.pdf', text: 'other report' },
  ] });
  assert.equal(c.options.cwd, cwd);
  assert.equal(c.refs[0], join(cwd, '设计 1.md'));
  assert.deepEqual(readFileSync(c.refs[1]), bytes);
  assert.equal(readFileSync(c.refs[2], 'utf8'), 'other report');
  assert.equal(c.images[0], 'data:image/webp;base64,' + images[0].data.toString('base64'));
  assert.doesNotMatch(c.prompt, /设计|report|chat_image|qb-chat-|zzz/);
  assert.match(c.prompt, /imageIds/);
  c.finish('OK');
  await c.done;
  assert.deepEqual(command('read', c).turns[0].inputs.files, ['report.pdf', 'report.pdf']);
  const unbound = await send('直接发布', { project: other });
  unbound.tool('create_ticket', { tickets: [one] });
  unbound.finish('OK');
  await unbound.done;
  assert.equal(store.list({ project: other }).length, 1);
});

test('publishing needs an explicit request in the current message', () => {
  for (const prompt of ['直接发布需求', '就按这版发', '发到看板', '可以了，发布吧。', 'publish this ticket']) {
    assert.ok(publishRequested(prompt), prompt);
  }
  for (const prompt of ['先不要发布', '不要发到看板', '不要发到 QuestBoard', '可以发布吗？', '讨论发布计划', '先出个草稿', 'do not publish it']) {
    assert.ok(!publishRequested(prompt), prompt);
  }
});

test('chat uses the same local control boundary as dispatch, and demo cannot invoke providers', async t => {
  const { store, providers, project } = setup(t);
  const server = createServer(store, new Center(store, providers), { demo: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const path = base + '/api/center/chat/send';
  const headers = { 'Content-Type': 'application/json', Origin: base };
  const post = () => fetch(path, { method: 'POST', headers, body: JSON.stringify({ project }) });
  assert.equal((await post()).status, 403);
  headers['X-QuestBoard-Control'] = '1';
  assert.match((await (await post()).json()).error, /离线演示/);
});
