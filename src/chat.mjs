import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { ensure } from '../dispatch/queue.mjs';
import { readCatalog, selectModel } from '../dispatch/models.mjs';
import { agentFile, context, documents, entries, compose, projectFolder, reference, instructions } from './chat-context.mjs';
import { chatTools, cardsFor, ticketInfo, publishRequested, imageUrl } from './chat-tools.mjs';

function text(value, max, verbatim = false) {
  ensure(typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0'), '对话内容为空或过长', 400);
  return verbatim ? value : value.trim();
}

function inputsOf({ paths = [], files = [], tickets = [] }) {
  ensure([paths, files, tickets].every(a => Array.isArray(a) && a.length <= 12), '每类参考资料最多 12 项', 400);
  return { paths, tickets, images: [], files: files.map(f => {
    const name = text(f?.name, 255);
    if (f.data === undefined) return { name, text: text(f.text, 64000, true) };
    ensure(typeof f.data === 'string' && Buffer.byteLength(f.data, 'base64') <= 8 * 1024 * 1024, '每个附件不能超过 8 MiB', 400);
    return { name, data: f.data };
  }) };
}

function liveTurn(turn, actor, publish) {
  const listeners = new Set();
  const task = {
    turn, actor, publish, answer: '', steps: [], listeners,
    emit(kind, value) {
      if (task.stopped && kind !== 'end') return;
      if (kind === 'delta') task.answer += value;
      if (kind === 'message') task.answer = value;
      if (kind === 'tool' || kind === 'status') {
        if (task.answer) {
          task.steps.push(task.answer);
          task.answer = '';
        }
        task.steps.push(value);
      }
      if (kind === 'cards') task.cards = value;
      for (const write of listeners) write(kind, value);
    },
  };
  return task;
}

export class Chat {
  active = new Map();
  catalogs = new Map();

  constructor(store, providers) {
    this.store = store;
    this.history = store.chats;
    this.providers = new Map([...providers].filter(([, provider]) => provider.chat));
  }

  catalog(provider, cwd) {
    const adapter = this.providers.get(provider);
    ensure(adapter, '此平台不支持对话', 400);
    const key = provider + '\n' + cwd;
    const cached = this.catalogs.get(key);
    if (cached && Date.now() - cached.time < 60000) return cached.request;
    const request = readCatalog(adapter.chat.catalog ? adapter.chat : adapter, cwd);
    this.catalogs.set(key, { time: Date.now(), request });
    request.catch(() => this.catalogs.delete(key));
    return request;
  }

  command(action, body) {
    const { project, id, turn, value } = body;
    ensure(Number.isSafeInteger(project) && (!id || Number.isSafeInteger(id)), '编号无效', 400);
    const db = this.history;
    if (action === 'list') return db.list(project, body.search);
    if (action === 'context') return { ...context(this.store, project),
      providers: [...this.providers].map(([id, p]) => ({ id, name: p.name })) };
    if (action === 'catalog') return this.catalog(body.provider, projectFolder(this.store, project).cwd);
    if (action === 'files') return entries(projectFolder(this.store, project).cwd, body.path);
    if (action === 'documents' || action === 'pin') {
      const ctx = context(this.store, project);
      if (action === 'documents') return documents(ctx);
      ctx.paths = inputsOf(body).paths;
      for (const path of ctx.paths) reference(ctx.cwd, path);
      db.pin(project, ctx.paths);
      return {};
    }
    if (action === 'send') return this.send(body);

    ensure(id, '请选择对话', 400);
    const chat = db.thread(project, id);
    const active = this.active.get(id);
    if (action === 'read') {
      const { remote, cwd, ...info } = chat;
      return { ...info, turns: db.messages(id), running: active?.turn };
    }
    if (action === 'image') {
      const image = db.image(id, body.image);
      if (!body.preview) return { url: imageUrl(image) };
      return sharp(image.data).autoOrient().resize(260, 200, { fit: 'inside', withoutEnlargement: true })
        .webp().toBuffer().then(data => ({ url: imageUrl({ mime: 'image/webp', data }) }));
    }
    if (action === 'stop') {
      if (active?.turn === turn) this.stop(active);
      return {};
    }
    ensure(!active, '请等待当前回复完成或先停止生成');
    if (action === 'edit' || action === 'publish') {
      const cards = action === 'edit' && cardsFor(this.store, chat, body.cards);
      return this.store.control((q, tx) => {
        const latest = db.batch(id);
        ensure(latest?.turn === turn && !latest.tickets.length, '草稿已发布或已更新');
        if (action === 'publish') return db.publish(chat, turn, latest.cards, text(body.actor, 64), tx);
        db.draft(turn, cards);
        return cards;
      });
    }
    ensure(['archive', 'rename', 'delete'].includes(action), '对话操作无效', 404);
    if (action === 'archive') ensure(typeof value === 'boolean', '请选择归档状态', 400);
    db.change(id, action, action === 'rename' ? text(value, 120) : value);
    return {};
  }

  send(body) {
    const { project, id, provider, model = '', effort = '', images = [], retry } = body;
    const actor = text(body.actor, 64);
    const adapter = this.providers.get(provider);
    ensure(adapter, '此平台不支持对话', 400);
    ensure(!this.active.has(id), '该对话正在回复中');
    const db = this.history;
    const chat = id ? db.thread(project, id) : { project, provider, pure: body.pure === true };
    const pure = !!chat.pure;
    ensure(body.pure === undefined || body.pure === pure, '请新建对话再切换模式', 400);
    ensure(chat.provider === provider, '请新建对话再切换平台');
    ensure(typeof model === 'string' && typeof effort === 'string', '模型或思考深度格式无效', 400);
    const batch = id && db.batch(id);
    let prompt, inputs;
    if (retry) {
      ensure(id, '请选择需要重试的对话', 400);
      const last = db.latest(id);
      ensure(last.id === retry && !(batch?.turn === retry && batch.tickets.length), '请重试最近一条未发布的消息');
      ({ prompt, inputs } = last);
    } else {
      prompt = text(body.prompt, 20000, true);
      inputs = inputsOf(body);
    }
    const ctx = projectFolder(this.store, project);
    const remote = !retry && adapter.resume && chat.cwd === ctx.cwd && chat.remote;
    const history = !pure && id && !remote && db.messages(id).filter(t => t.id !== retry).slice(-12)
      .map(t => t.prompt + '\n' + t.answer).join('\n').slice(-32000);
    const refs = new Set(inputs.paths);
    if (!pure) {
      for (const path of db.paths(project)) refs.add(path);
      const agent = !remote && agentFile(ctx.cwd);
      if (agent) refs.add(agent);
    }
    const paths = [...refs].map(path => reference(ctx.cwd, path));
    const tickets = inputs.tickets.map(id => {
      const ticket = ticketInfo(this.store, project, id);
      return pure ? ticket : { id, title: ticket.title };
    });
    const sent = this.store.control((q, tx) =>
      db.begin({ project, id, provider, model, effort, pure, actor, prompt, inputs, images }, tx.now));
    chat.id = sent.id;
    const attachments = db.folder('chat-attachments', chat.id);
    for (const file of inputs.files) paths.push(join(attachments, file.key));
    const message = compose({ prompt, inputs, tickets, batch: !pure && !remote && batch, history,
      paths: adapter.chat.resourceLinks ? [] : paths });
    const task = liveTurn(sent.turn, actor, !retry && publishRequested(prompt));
    this.active.set(chat.id, task);
    task.done = this.run(chat, task, ctx, { adapter, remote, model, effort, inputs, message, paths, attachments });
    return { id: sent.id, turn: sent.turn };
  }

  async run(chat, task, ctx, { adapter, remote, model, effort, inputs, message, paths, attachments }) {
    let error = '';
    try {
      const selected = selectModel(await this.catalog(chat.provider, ctx.cwd), { model, effort }, true);
      if (task.stopped) return;
      const cwd = ctx.cwd || this.history.folder('chat-workspaces', chat.id);
      if (!ctx.cwd) mkdirSync(cwd, { recursive: true });
      const tools = chatTools(this.store, chat, task);
      const options = chat.pure ? {} : { instructions: instructions(ctx) };
      if (existsSync(attachments)) options.attachments = attachments;
      const driver = task.driver = await adapter.create({ cwd, ...selected, tools, chat: options });
      if (task.stopped) return;
      const opts = { cwd, readOnly: false };
      const session = task.session = await (remote ? driver.resume({ ...opts, id: remote }) : driver.open(opts));
      if (task.stopped) return;
      const images = inputs.images.map(f => imageUrl(this.history.image(chat.id, f.id)));
      const result = await session.run(message, task.emit, images, paths);
      if (result.status === 'interrupted') task.stopped = true;
      if (!task.stopped) {
        task.answer = result.answer || task.answer;
        ensure(task.answer || task.cards, '平台没有返回回复，请检查登录与可用模型');
        this.history.saveSession(chat.id, session.id, ctx.cwd);
      }
    } catch (e) {
      error = e.safe || e.status ? e.message : '对话启动失败，请检查平台连接和工程目录';
    } finally {
      clearTimeout(task.timer);
      await task.driver?.close().catch(() => { error ||= '平台连接未正常关闭'; });
      this.history.finish(task.turn, task.answer, task.steps, task.stopped ? '已停止生成' : error);
      this.active.delete(chat.id);
      task.emit('end');
    }
  }

  stream({ project, id, turn }, res) {
    this.history.thread(project, id);
    const task = this.active.get(id);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    function write(kind, value) {
      res.write(JSON.stringify({ kind, value }) + '\n');
      if (kind === 'end') res.end();
    }
    if (!task || task.turn !== turn) return write('end');
    write('snapshot', { steps: task.steps, answer: task.answer, cards: task.cards });
    task.listeners.add(write);
    res.on('close', () => task.listeners.delete(write));
  }

  stop(task) {
    if (task.stopped) return;
    task.stopped = true;
    task.session?.interrupt().catch(() => {});
    task.timer = setTimeout(() => task.driver?.close().catch(() => {}), 3000);
  }

  async close() {
    for (const task of this.active.values()) this.stop(task);
    await Promise.all([...this.active.values()].map(t => t.done));
    if (this.history.temp) rmSync(this.history.temp, { recursive: true, force: true });
  }
}
