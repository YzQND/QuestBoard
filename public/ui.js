import { categoryLabel, en, message, sampleText, tr } from './i18n.js';

export const $ = (selector) => document.querySelector(selector);
export const esc = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  );

export const statuses = {
  open: [tr('待接单', 'Open'), 'CircleDashed'],
  active: [tr('进行中', 'In progress'), 'CircleDot'],
  review: [tr('待验收', 'In review'), 'CircleCheck'],
  done: [tr('已完成', 'Done'), 'CircleCheck'],
};
export const priorities = {
  P0: tr('紧急', 'Urgent'), P1: tr('高', 'High'), P2: tr('普通', 'Normal'), P3: tr('低', 'Low'),
};
export const categories = {
  程序: ['CodeXml', 'blue'],
  文案策划: ['NotebookPen', 'amber'],
  关卡策划: ['Map', 'teal'],
  动画: ['Clapperboard', 'rose'],
  场景美术: ['Palette', 'purple'],
  技术美术: ['Boxes', 'blue'],
  UI: ['PanelsTopLeft', 'pink'],
  地编: ['MountainSnow', 'teal'],
  特效: ['Sparkles', 'violet'],
  音频: ['AudioLines', 'cyan'],
  测试: ['Bug', 'red'],
  其他: ['Tag', 'gray'],
};
// Retain the original badges on older tickets without adding new presets.
const legacyCategories = {
  策划: categories.文案策划,
  美术: categories.场景美术,
  关卡: categories.关卡策划,
  界面: categories.UI,
};
export function categoryOptions(tickets) {
  const custom = tickets.map(t => t.category).filter(name => !Object.hasOwn(legacyCategories, name));
  return [...new Set([...Object.keys(categories), ...custom])];
}
export const state = {
  project: Number(localStorage.qbProject) || 0,
  user: localStorage.qbUser || '制作人',
  tickets: [],
  projects: [],
  view: localStorage.qbView === 'list' ? 'list' : 'board',
  sort: '优先级',
  filters: {},
};
export const projectName = () => state.projects.find((p) => p.id === state.project)?.name;
// Keep the underlying identity and project names stable across language changes.
export const actorLabel = (name) => name === '制作人' && !localStorage.qbUser ? tr('制作人', 'Producer') : name;
export const projectLabel = (name = projectName()) => state.demo || name === '浮岛纪行（示例）' ? sampleText(name) : name;
export const ticketText = value => state.demo || projectName() === '浮岛纪行（示例）' ? sampleText(value) : value;
export const ticketNo = (id) => '#' + String(id).padStart(3, '0');
const timeFormat = new Intl.DateTimeFormat(en ? 'en-US' : 'zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
export const when = (time) => timeFormat.format(time);
export const remaining = (t) => Math.max(0, Math.ceil((t.leaseUntil - Date.now()) / 60000)) + tr(' 分钟', ' min');

const icons = new Map();
export function icon(name, size = 16) {
  const key = name + size;
  if (!icons.has(key)) {
    const svg = lucide.createElement(lucide[name], {
      width: size,
      height: size,
      'stroke-width': 1.9,
      'aria-hidden': true,
    });
    icons.set(key, svg.outerHTML);
  }
  return icons.get(key);
}
export function status(key) {
  const [label, glyph] = statuses[key];
  const shape =
    key === 'active'
      ? '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8.1" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M10 4a6 6 0 0 1 0 12Z" fill="currentColor"/></svg>'
      : icon(key === 'review' ? 'Clock3' : glyph, 18);
  return '<span class="state ' + key + '">' + shape + label + '</span>';
}
export function category(value) {
  const [glyph, tint] = Object.hasOwn(categories, value) ? categories[value]
    : Object.hasOwn(legacyCategories, value) ? legacyCategories[value] : categories.其他;
  return `<span class="tag ${tint}">${icon(glyph, 13)}<span>${esc(categoryLabel(value))}</span></span>`;
}
export function priority(key) {
  return `<span class="priority ${key}" title="${priorities[key]}${tr('优先级', ' priority')}">${icon('Flag', 13)}${key}</span>`;
}

// Distinguishable small pixel portraits for workers, deterministic across sessions.
export function avatar(name, human = false) {
  const palette = [
    ['#dde9ff', '#4e80df'],
    ['#fce6c7', '#e58938'],
    ['#e8e1ff', '#8961dc'],
    ['#cdf1e7', '#25a68e'],
    ['#ffdee7', '#e05781'],
    ['#dbf0fc', '#259dc3'],
  ];
  const hash = [...name].reduce((v, c) => (v * 31 + c.codePointAt(0)) >>> 0, 0);
  const [bg, suit] = palette[hash % palette.length];
  const hat = ['M5 5V3h2v2zm8 0V3h2v2z', 'M9 5V2h2v3zM8 2h4v1H8z', 'M4 6V3h2v1h1v2zm9 0V4h1V3h2v3z'][
    hash % 3
  ];
  const robot = `<path fill="${suit}" d="${hat} M5 5h10v2h2v3h1v3h-2v2h-3v1h2v4H5v-4h2v-1H4v-2H2v-3h1V7h2Z"/>
    <path fill="#242743" d="M5 8h10v6H5z"/><path fill="white" d="M7 9h2v3H7zm4 0h2v3h-2zM8 16h4v2H8z"/>`;
  const person =
    '<path fill="#5b54b3" d="M3 20v-3h2v-2h10v2h2v3z"/><path fill="#353155" d="M4 12V6h2V4h3V3h5v2h2v2h1v5h-2v2H5v-2z"/><path fill="#ffcf9f" d="M5 10h2V8h2V7h2v2h4v1h1v2h-2v2h-2v2H8v-2H6v-2H5z"/><path fill="#312b4e" d="M8 10h1v2H8zm4 0h1v2h-1z"/>';
  return `<svg class="avatar" aria-hidden="true" style="background:${human ? '#e3dfff' : bg}" viewBox="0 0 20 20" shape-rendering="crispEdges">${human ? person : robot}</svg>`;
}
export function owner(name) {
  return name
    ? `<span class="owner">${avatar(name)}<span>${esc(actorLabel(name))}</span></span>`
    : `<span class="owner vacant">${icon('CircleUserRound', 19)}${tr('未接单', 'Unassigned')}</span>`;
}
export function assignment(t) {
  const label = {
    queued: tr('已排队', 'Queued'), starting: tr('启动中', 'Starting'),
    stopping: tr('停止中', 'Stopping'), held: tr('待处理', 'On hold'),
  }[t.dispatchStatus];
  return label
    ? `<span class="owner ac-tag ${t.dispatchStatus === 'held' ? 'amber' : 'violet'}">${label}</span>`
    : owner(t.agent);
}
export function options(values, selected, label = v => v) {
  return values
    .map((v) => `<option value="${esc(v)}" ${selected === v ? 'selected' : ''}>${esc(label(v))}</option>`)
    .join('');
}
export async function api(path, body, headers) {
  const res = await fetch(
    '/api/' + path,
    body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(body),
        }
      : { headers },
  );
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(message(data.error)), { status: res.status });
  return data;
}
export async function centerRequest(path, body) {
  const response = await fetch('/api/center' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-QuestBoard-Control': '1', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (response.status === 404 && path.startsWith('?project=')) {
    throw new Error(tr('当前服务版本不支持控制中心。请先停止旧服务，再双击 Start-QuestBoard.cmd。',
      'The server is out of date. Stop it and restart QuestBoard with Start-QuestBoard.cmd.'));
  }
  if (!response.ok) throw new Error(result.error ? message(result.error) : tr('控制中心连接失败', 'Cannot reach Agent Center'));
  return result;
}
let timeout;
export function toast(text, error = false) {
  const el = $('#toast');
  el.innerHTML = icon(error ? 'CircleAlert' : 'Check', 17) + esc(text);
  el.hidden = false;
  clearTimeout(timeout);
  timeout = setTimeout(() => (el.hidden = true), 3200);
}
export const panel = $('#panel');
export function show(title, body, className = '') {
  panel.className = className;
  panel.innerHTML = `<div class="modalhead"><h2 id="dialogTitle">${title}</h2><div class="spacer"></div>
    <button class="flat square" data-do="close" aria-label="${tr('关闭', 'Close')}">${icon('X', 20)}</button></div>${body}`;
  if (!panel.open) panel.showModal();
  panel.scrollTop = 0;
  panel.querySelector('[autofocus]')?.focus();
}
export function report(error) {
  const text =
    error.message === 'Failed to fetch' ? tr('无法连接服务，请检查 QuestBoard 是否已启动', 'Cannot connect. Check that QuestBoard is running.') : message(error.message);
  if (panel.open) {
    let notice = panel.querySelector('.error');
    if (!notice) {
      notice = document.createElement('div');
      notice.className = 'error';
      notice.setAttribute('role', 'alert');
      $('.modalhead').after(notice);
    }
    notice.textContent = text;
    notice.scrollIntoView({ block: 'nearest' });
  } else toast(text, true);
}
export async function copy(text, notice = tr('已复制', 'Copied')) {
  await navigator.clipboard.writeText(text);
  if (panel.open) {
    const message = document.createElement('div');
    message.className = 'copied';
    message.textContent = notice;
    panel.append(message);
    setTimeout(() => message.remove(), 1400);
  } else toast(notice);
}
