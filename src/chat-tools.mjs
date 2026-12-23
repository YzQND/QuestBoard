import { ensure } from '../dispatch/queue.mjs';
import { brief } from './store.mjs';

const string = { type: 'string' };
const integer = { type: 'integer', minimum: 1 };
const ids = description => ({ type: 'array', items: integer, description });
const drafts = {
  type: 'array', minItems: 1, maxItems: 12,
  items: {
    type: 'object', additionalProperties: false, required: ['title', 'description'],
    properties: {
      title: string, description: string, acceptance: string, category: string,
      priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
      after: ids('1-based positions of earlier items in this batch that should be finished first'),
      dependsOn: ids('Existing prerequisite ticket IDs in this project'),
      imageIds: ids('Only the chat images the producer wants attached'),
    },
  },
};

function references(values = [], check, max = 32) {
  ensure(Array.isArray(values) && values.length <= max &&
    values.every(n => Number.isSafeInteger(n) && n > 0 && check(n)), '附件或前置需求编号无效', 400);
  return [...new Set(values)];
}

export function ticketInfo(store, project, id) {
  const { project: owner, title, category, status, priority, description, acceptance, result, reopenReason } = store.get(id);
  ensure(owner === project, '找不到该项目的需求', 404);
  return { id, title, category, status, priority, description, acceptance, result, reopenReason };
}

export function cardsFor(store, chat, list) {
  ensure(Array.isArray(list) && list.length && list.length <= 12, '每批可以整理 1 到 12 条需求', 400);
  return list.map((item, index) => {
    ensure(item && typeof item === 'object', '草稿格式无效', 400);
    const [title, description, acceptance, category, priority] = brief(item);
    const after = references(item.after, n => n <= index);
    const dependsOn = references(item.dependsOn, id => ticketInfo(store, chat.project, id), 32 - after.length);
    const imageIds = references(item.imageIds, id => store.chats.image(chat.id, id), 6);
    return { title, description, acceptance, category, priority, after, dependsOn, imageIds };
  });
}

export function publishRequested(prompt) {
  const message = prompt.trim();
  if (/[?？]|等我|稍后|再决定|\b(?:don['’]t|do not|never|without|draft only)\b/i.test(message)) return false;
  if (/(?:不|勿|别|禁止|取消|暂缓|无需)[^，。！？,\n]{0,8}(?:发|建单|提单|提交)/.test(message)) return false;
  const explicit = /(?:请|直接|立即|确认|现在|可以|帮我)(?:批量)?(?:发布|发到|建单|提单|提交到|发吧)/;
  const board = /(?:发到|发布到|提交到)\s*(?:(?:需求)?看板|QuestBoard\b)|(?:发布(?:需求|吧)?|建单|发吧|就按.{0,12}发)[！!。.]?$/i;
  const english = /\b(?:publish|post (?:it|this|to)|create (?:a |the )?tickets?)\b/i;
  return explicit.test(message) || board.test(message) || english.test(message);
}

export function imageUrl({ mime, data }) {
  return 'data:' + mime + ';base64,' + Buffer.from(data).toString('base64');
}

export function chatTools(store, chat, task) {
  const { project } = chat;
  const history = store.chats;
  const json = data => ({ text: JSON.stringify(data) });
  const tool = (name, description, properties, required, handler) => ({
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    call(args) {
      ensure(!task.stopped, '对话已停止');
      const detail = args.q || (args.id && '#' + args.id);
      task.emit('tool', detail ? name + ' · ' + detail : name);
      try { return handler(args); }
      catch (error) {
        if (!error.status) throw error;
        return json({ error: error.message });
      }
    },
  });

  function save(items, publish) {
    const latest = history.batch(chat.id);
    if (latest?.turn === task.turn && latest.tickets.length) return json({ published: latest.tickets });
    if (!items && latest && !latest.tickets.length) items = latest.cards;
    const cards = cardsFor(store, chat, items);
    const allowed = publish && task.publish;
    const tickets = store.control((q, tx) => {
      history.draft(task.turn, cards);
      if (allowed) return history.publish(chat, task.turn, cards, task.actor, tx);
    });
    task.emit('cards', { cards, tickets: tickets ?? [] });
    return json(tickets ? { project, published: tickets } :
      { savedDrafts: cards.length, published: false, message: 'Draft only. The producer can publish from the card.' });
  }

  return [
    tool('list_tickets', 'Search current project tickets by keyword. Omit q to see recent tickets.', { q: string }, [], ({ q }) =>
      json(store.list({ project, q }).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 80)
        .map(({ id, title, priority, status }) => ({ id, title, priority, status })))),
    tool('get_ticket', 'Read a ticket in this project.', { id: integer }, ['id'], ({ id }) =>
      json(ticketInfo(store, project, id))),
    tool('draft_ticket', 'Save or revise the full ticket draft batch. Never publishes.', { tickets: drafts }, ['tickets'],
      args => save(args.tickets, false)),
    tool('create_ticket', 'Publish once when explicitly requested. Omit tickets to publish the pending batch unchanged.',
      { tickets: drafts }, [], args => save(args.tickets, true)),
  ];
}
