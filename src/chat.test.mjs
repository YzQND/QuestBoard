import { execFileSync } from 'node:child_process';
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
    name: 'Local', chat: true, chatReadOnly: true, resume: true,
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
  return { cwd, store, project, other, providers, command, send, adapter, chat };
}

test('discussion uses native file references, exposes scoped project and board tools and resumes without scheduling work', async t => {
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
  assert.deepEqual(call.policy, { cwd, readOnly: true });
  assert.deepEqual(call.options.tools.map(t => t.name), ['list_tickets', 'get_ticket', 'draft_ticket', 'create_ticket',
    'list_project_files', 'read_project_file', 'write_project_file']);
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

async function use(call, tool, args) {
  return JSON.parse((await call.tool(tool, args)).text);
}

test('one chat can edit main natively while another reads and publishes without a second write grant', async t => {
  const { adapter, cwd, send, store, project } = setup(t);
  adapter.chatNativeWrite = true;
  const writer = await send('整理设计文档');
  assert.equal(writer.options.cwd, cwd);
  assert.equal(writer.policy.readOnly, false);
  const path = 'design.md';
  writeFileSync(join(writer.policy.cwd, path), 'native change');
  const saved = await use(writer, 'write_project_file', { path: 'docs/notes.md', text: 'notes' });
  assert.ok(saved.version, saved.error);

  const second = await send('直接发布需求', { pure: true });
  assert.equal(second.policy.readOnly, true);
  assert.deepEqual(store.control(q => q.writeFolders()), [cwd]);
  const read = await use(second, 'read_project_file', { path });
  assert.equal(read.text, 'native change');
  const edit = () => use(second, 'write_project_file', { path, version: read.version, text: 'new draft' });
  assert.match((await edit()).error, /占用/);
  assert.equal(readFileSync(join(cwd, path), 'utf8'), 'native change');
  const { published } = await use(second, 'create_ticket', { tickets: [one] });
  assert.equal(store.get(published[0]).origin.chat, second.id);
  assert.deepEqual(store.control(q => q.current()), []);

  writer.finish('保存完成');
  await writer.done;
  assert.deepEqual(store.control(q => q.writeFolders()), []);
  assert.ok((await edit()).version);
  second.finish('已发布');
  await second.done;
  assert.equal(store.list({ project }).length, 1);
});

test('resuming a chat refreshes native writes and the project network preference each turn', async t => {
  const { adapter, cwd, send, store, project } = setup(t);
  adapter.chatNativeWrite = true;
  const network = enabled => store.control(q => q.save(project, { ...q.settings(project), network: enabled }));
  network(true);
  const first = await send('开始');
  assert.deepEqual(first.policy, { cwd, readOnly: false, permissions: { network: true } });
  first.finish('完成');
  await first.done;
  network(false);
  const other = await send('另一个对话');
  const next = await send('继续', { id: first.id });
  assert.deepEqual(next.policy, { cwd, readOnly: true, permissions: { network: false }, id: 'private-remote-id' });
  next.finish('已读');
  other.finish('完成');
  await Promise.all([next.done, other.done]);
  network(true);
  const last = await send('再编辑', { id: first.id });
  assert.deepEqual(last.policy, { ...first.policy, id: 'private-remote-id' });
  last.finish('完成');
  await last.done;
});

test('a native chat retains its grant through shutdown and marks a failed close uncertain', async t => {
  const { adapter, cwd, send, command, store, project } = setup(t);
  adapter.chatNativeWrite = true;
  const create = adapter.create;
  const closing = Promise.withResolvers();
  const exit = Promise.withResolvers();
  adapter.create = async options => ({ ...await create(options), close() {
    closing.resolve();
    return exit.promise;
  } });
  const writer = await send('更新设计');
  adapter.create = create;
  writer.finish('已保存');
  await closing.promise;
  try {
    assert.deepEqual(store.control(q => q.writeFolders()), [cwd]);
    assert.deepEqual(store.control(q => q.uncertainWrites(project)), []);
  } finally { exit.reject(new Error('timeout')); }
  await writer.done;
  assert.match(command('read', writer).turns[0].error, /未正常关闭/);
  const writes = () => store.control(q => q.uncertainWrites(project).map(({ kind, source }) => [kind, source]));
  assert.deepEqual(writes(), [['chat', writer.turn]]);
  const protectedChat = await send('继续讨论');
  assert.equal(protectedChat.policy.readOnly, true);
  protectedChat.finish('已读');
  await protectedChat.done;
  assert.deepEqual(writes(), [['chat', writer.turn]]);
});

test('ACP switches between main and scratch with fresh sessions and absolute project references', async t => {
  const { adapter, cwd, send } = setup(t);
  adapter.chatNativeWrite = true;
  adapter.chat = { isolated: true, resourceLinks: true };
  const file = join(cwd, 'Air.hlsl');
  writeFileSync(file, 'shader source');
  const paths = ['Air.hlsl'];
  const first = await send('查看文件', { paths });
  assert.equal(first.policy.cwd, cwd);
  assert.deepEqual(first.refs, [file]);
  first.finish('first analysis');
  await first.done;

  const other = await send('正在写入');
  const scratch = await send('继续分析', { id: first.id, paths });
  assert.notEqual(scratch.policy.cwd, cwd);
  assert.equal(scratch.policy.readOnly, true);
  assert.equal(scratch.policy.id, undefined);
  assert.deepEqual(scratch.refs, [file]);
  assert.match(scratch.prompt, /first analysis/);
  scratch.finish('second analysis');
  await scratch.done;
  const resumed = await send('继续', { id: first.id, paths });
  assert.equal(resumed.policy.cwd, scratch.policy.cwd);
  assert.equal(resumed.policy.id, 'private-remote-id');
  assert.deepEqual(resumed.refs, [file]);
  resumed.finish('third analysis');
  other.finish('完成');
  await Promise.all([resumed.done, other.done]);

  const main = await send('修改文件', { id: first.id, paths });
  assert.equal(main.policy.cwd, cwd);
  assert.equal(main.policy.readOnly, false);
  assert.equal(main.policy.id, undefined);
  assert.deepEqual(main.refs, [file]);
  assert.match(main.prompt, /third analysis/);
  main.finish('完成');
  await main.done;
});

test('a queued branch waits for native main edits, then the next chat is protected until integration', async t => {
  const { cwd, adapter, store, project, providers, send, chat } = setup(t);
  adapter.chatNativeWrite = true;
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  store.control(q => q.save(project, { ...q.settings(project), network: true, isolated: true, gitCommit: true }));
  const center = new Center(store, providers);
  // Admit pending work on release, even if the producer immediately follows up.
  let admitted;
  center.launch = next => { admitted = next; };
  chat.onWriteReleased = () => center.wake();
  const writer = await send('编辑文件');
  assert.equal(writer.policy.readOnly, false);
  writeFileSync(join(cwd, 'producer.txt'), 'draft');
  const ticket = store.create({ project, ...one });
  const job = store.control((q, tx) => {
    q.enqueue(ticket, { ...q.settings(project), dynamic: true, kind: 'once', ue: false, paths: [] }, tx.now);
    return q.current()[0];
  });
  center.paused = false;
  center.pump();
  assert.equal(admitted, undefined);
  assert.match(center.snapshot(project).jobs[0].reason, /等待对话/);
  await assert.rejects(center.command('/api/center/work/commit', { project, cwd, message: 'busy' }), /正在写入/);
  writer.finish('完成');
  await writer.done;
  assert.equal(admitted?.id, job.id);
  assert.equal(admitted.status, 'starting');
  center.paused = true;
  const guarded = await send('更新文档', { id: writer.id });
  assert.equal(guarded.policy.readOnly, true);
  assert.equal(guarded.policy.permissions.network, true);
  assert.deepEqual(store.control(q => q.writeFolders()), []);
  const save = path => use(guarded, 'write_project_file', { path, text: 'doc' });
  assert.match((await save('Source/a.txt')).error, /docs/);
  assert.ok((await save('docs/review.md')).version);
  store.control((q, tx) => {
    q.update(q.job(job.id), 'running', '', tx.now);
    const current = q.job(job.id);
    tx.finish(current, 'ready', 'tested');
    q.update(current, 'review', '', tx.now);
    q.versions.edit(q.versions.get(job.id), 'publishing', { plan: { delta: ['docs/merge.md'] } }, tx.now);
  });
  assert.match((await save('docs/merge.md')).error, /占用/);
  guarded.finish('完成');
  await guarded.done;
  store.control((q, tx) => q.versions.edit(q.versions.get(job.id), 'merged', {}, tx.now));
  const final = await send('继续', { id: writer.id });
  assert.equal(final.policy.readOnly, false);
  final.finish('完成');
  await final.done;
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain', '-uall'), '?? docs/review.md\n?? producer.txt');
});

test('two producers can discuss concurrently but cannot overwrite a newer edit or a shared grant', async t => {
  const { cwd, store, project, send, command, providers } = setup(t);
  const ticket = store.create({ project, ...one });
  const first = await send('编辑文件');
  const second = await send('讨论方案', { pure: true });
  assert.equal(first.policy.readOnly, true);
  assert.equal(second.policy.readOnly, true);
  assert.deepEqual(store.control(q => q.writeFolders()), []);
  const path = 'docs/设计/1.md';
  const created = await use(first, 'write_project_file', { path, text: 'one' });
  assert.ok(created.version, created.error);
  const read = await use(second, 'read_project_file', { path });
  assert.deepEqual(read, { text: 'one', version: created.version });
  assert.ok((await use(second, 'write_project_file', { path, version: read.version, text: 'two' })).version);
  assert.match((await use(first, 'write_project_file', { path, version: read.version, text: 'three' })).error, /已更新/);
  assert.equal(readFileSync(join(cwd, path), 'utf8'), 'two');
  const center = new Center(store, providers);
  store.control((q, tx) => q.enqueue(ticket, { ...q.settings(project), kind: 'task', ue: false, paths: ['file.txt'] }, tx.now));
  assert.equal(center.snapshot(project).jobs[0].reason, '');
  store.control((q, tx) => q.update(q.current()[0], 'running', '', tx.now));
  assert.match((await use(first, 'write_project_file', { path: 'file.txt', text: 'bad' })).error, /占用/);
  assert.ok((await use(first, 'write_project_file', { path: 'other.md', text: 'fine' })).version);
  first.finish('完成');
  second.finish('了解');
  await Promise.all([first.done, second.done]);
  assert.equal(command('context').access, 'project');
});

test('project tools follow queued, active, returned, publishing and closed branches within one turn', async t => {
  const { cwd, store, project, send, command, other } = setup(t);
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(cwd, 'code.js'), 'producer');
  git('add', 'code.js');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  store.control(q => q.save(project, { ...q.settings(project), isolated: true }));
  const call = await send('写文档');
  const save = (path, text = 'text', version) => use(call, 'write_project_file', { path, text, version });
  const ticket = store.create({ project, ...one });
  const id = store.control((q, tx) => {
    q.enqueue(ticket, { ...q.settings(project), kind: 'auto', ue: false, paths: [] }, tx.now);
    return q.current()[0].id;
  });
  assert.equal(command('context').access, 'project');
  const read = await use(call, 'read_project_file', { path: 'code.js' });
  const pending = save('code.js', 'stale result', read.version);
  store.control((q, tx) => {
    const job = q.job(id);
    tx.take(job);
    q.update(job, 'starting', '', tx.now);
  });
  assert.match((await pending).error, /docs/);
  assert.equal(command('context').access, 'docs');
  assert.equal(command('context', { project: other }).access, 'local');
  assert.equal((await use(call, 'read_project_file', { path: 'code.js' })).text, 'producer');
  for (const path of ['code.js', 'docs-old/file.md', 'docs/../x.md', 'docs/.git/config', 'docs/sub/../../src.js'])
    assert.ok((await save(path)).error, path);
  const doc = await save('./docs/draft.md');
  assert.ok(doc.version, doc.error);
  store.control((q, tx) => {
    q.update(q.job(id), 'running', '', tx.now, 'branch');
    const live = q.job(id);
    tx.finish(live, 'ready', 'tested');
    q.update(live, 'review', '', tx.now);
  });
  const edit = (state, patch = {}) => store.control((q, tx) => q.versions.edit(q.versions.get(id), state, patch, tx.now));
  for (const state of ['waiting', 'fixing', 'returned']) {
    edit(state);
    assert.equal(command('context').access, 'docs');
  }
  edit('publishing', { plan: { delta: ['docs/merged.md'] } });
  assert.match((await save('docs/merged.md')).error, /占用/);
  assert.ok((await save('docs/second.md')).version);
  edit('merged');
  assert.equal(command('context').access, 'project');
  assert.ok((await save('code.js', 'new', read.version)).version);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.equal(git('status', '--porcelain', '-uall'), 'M code.js\n?? docs/draft.md\n?? docs/second.md');
  git('add', 'docs/draft.md');
  assert.match((await save('docs/draft.md', 'change', doc.version)).error, /暂存/);
  call.finish('done');
  await call.done;
});

test('isolated ACP chats receive relative references, uploaded copies and the same project tools on resume', async t => {
  const { cwd, adapter, send, store } = setup(t);
  adapter.chat = { resourceLinks: true, isolated: true };
  writeFileSync(join(cwd, 'design.md'), 'design');
  const call = await send('review', { paths: ['design.md'], files: [{ name: 'notes.txt', text: 'abc' }] });
  assert.notEqual(call.options.cwd, cwd);
  assert.equal(call.policy.readOnly, true);
  assert.equal(call.refs.length, 1);
  assert.equal(readFileSync(call.refs[0], 'utf8'), 'abc');
  assert.match(call.prompt, /design.md/);
  assert.ok(!call.prompt.includes(cwd));
  assert.equal((await use(call, 'read_project_file', { path: 'design.md' })).text, 'design');
  writeFileSync(join(cwd, 'large.md'), '文'.repeat(200000));
  const chunk = await use(call, 'read_project_file', { path: 'large.md' });
  assert.equal(chunk.nextOffset, Buffer.byteLength(chunk.text));
  const rest = await use(call, 'read_project_file', { path: 'large.md', offset: chunk.nextOffset });
  assert.match(rest.text, /^文+$/);
  assert.equal(chunk.editable, false);
  writeFileSync(join(cwd, 'id_rsa'), 'private');
  assert.ok((await use(call, 'read_project_file', { path: 'id_rsa' })).error);
  assert.ok((await use(call, 'write_project_file', { path: 'docs/note.md', text: 'result' })).version);
  assert.equal(readFileSync(join(cwd, 'docs/note.md'), 'utf8'), 'result');
  call.finish('done');
  await call.done;
  const next = await send('continue', { id: call.id });
  assert.equal(next.policy.id, 'private-remote-id');
  assert.equal(next.policy.cwd, call.policy.cwd);
  next.finish('done');
  await next.done;
  store.chats.db.prepare('UPDATE chats SET projectTools=0 WHERE id=?').run(call.id);
  const upgraded = await send('upgrade', { id: call.id });
  assert.equal(upgraded.policy.id, undefined);
  assert.match(upgraded.prompt, /Prior discussion/);
  upgraded.finish('done');
  await upgraded.done;
});

test('a pending model lookup is cancellable and takes no write grant until launch', async t => {
  const { store, project, adapter, chat, cwd, command, send } = setup(t);
  const catalog = Promise.withResolvers();
  const models = adapter.catalog();
  adapter.catalog = () => catalog.promise;
  adapter.chatReadOnly = true;
  const turn = command('send', { actor: '策划', provider: 'local', prompt: '暂停' });
  const done = chat.active.get(turn.id).done;
  assert.equal(store.control(q => q.canWriteChat(project, cwd)), true);
  command('stop', turn);
  await done;
  assert.equal(chat.active.size, 0);

  const pending = send('只读讨论');
  const ticket = store.create({ project, ...one });
  store.action(ticket.id, 'claim', { actor: 'Tester' });
  catalog.resolve(models);
  const call = await pending;
  assert.equal(call.policy.readOnly, true);
  call.finish('已读');
  await call.done;
  assert.deepEqual(store.control(q => q.writeFolders()), []);
});

test('a checkout switch during model lookup cannot launch a stale chat', async t => {
  const { store, project, adapter, chat, cwd, command } = setup(t);
  const catalog = Promise.withResolvers();
  const models = adapter.catalog();
  adapter.catalog = () => catalog.promise;
  const turn = command('send', { actor: '策划', provider: 'local', prompt: '换目录' });
  const done = chat.active.get(turn.id).done;
  const other = join(cwd, 'other');
  mkdirSync(other);
  store.control(q => q.save(project, { ...q.settings(project), cwd: other }));
  catalog.resolve(models);
  await done;
  assert.match(command('read', turn).turns[0].error, /工程目录已变化/);
  assert.deepEqual(store.control(q => q.writeFolders()), []);
});

test('a stopped chat loses tools, and legacy uncertain writes still need confirmation', async t => {
  const { store, project, adapter, send, providers, command } = setup(t);
  const center = new Center(store, providers);
  const create = adapter.create;
  adapter.create = async options => ({ ...await create(options), async close() { throw new Error('timeout'); } });
  const ticket = store.create({ project, ...one });
  const call = await send('直接发布需求');
  call.finish('完成');
  await call.done;
  assert.match(command('read', call).turns[0].error, /未正常关闭/);
  assert.throws(() => call.tool('create_ticket', { tickets: [one] }), /已停止/);
  const writes = () => store.control(q => q.uncertainWrites(project));
  assert.match((await use(call, 'write_project_file', { path: 'late.md', text: 'no' })).error, /已停止/);
  assert.deepEqual(writes(), []);
  store.control(q => q.finishWrite(q.holdWrite(project, 'chat', call.turn, q.settings(project).cwd), true));
  const [{ id, kind, source }] = writes();
  assert.equal(kind, 'chat');
  assert.equal(source, call.turn);
  assert.throws(() => store.action(ticket.id, 'claim', { actor: 'Tester' }), /对话/);

  adapter.chatReadOnly = true;
  const read = await send('只读讨论');
  assert.equal(read.policy.readOnly, true);
  assert.match((await use(read, 'write_project_file', { path: 'busy.md', text: 'no' })).error, /占用/);
  read.finish('已读');
  await read.done;
  assert.deepEqual(writes().map(w => w.id), [id]);
  const release = confirmed => center.command('/api/center/release-write', { project, id, confirmed });
  await assert.rejects(release(false), /确认/);
  await release(true);
  await assert.rejects(release(true), /已变化/);
  store.action(ticket.id, 'claim', { actor: 'Tester' });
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
  assert.deepEqual(first.policy, { cwd, readOnly: true });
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
  await assert.rejects(send(prompt, { id: draft.id }), /草稿已发布或已更新/);
  const next = await send(prompt, { id: draft.id, draftVersion: command('read', draft).draftVersion });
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
  const { turns, draftVersion } = command('read', { id });
  const { cards } = turns[0];
  cards[0].priority = 'P1';
  command('edit', { id, turn, cards, draftVersion });
  cards[0].priority = 'P3';
  assert.throws(() => command('edit', { id, turn, cards, draftVersion }), { status: 409 });
  assert.throws(() => command('publish', { id, turn, actor: '旧页面', draftVersion }), { status: 409 });
  await assert.rejects(send('请发布', { id, draftVersion }), { status: 409 });
  assert.deepEqual(store.list({ project }), []);
  const current = command('read', { id }).draftVersion;
  const ids = command('publish', { id, turn, actor: '手动发布', draftVersion: current });
  assert.throws(() => command('publish', { id, turn, actor: '再次点击', draftVersion: current }), /已发布/);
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
  const { draftVersion } = command('read', { id: c.id });
  assert.throws(() => command('publish', { ...revised, actor: '我', draftVersion }), /图片/);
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
