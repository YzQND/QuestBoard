const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => entities[c]);
const kinds = {
  start: '启动', message: 'Agent 消息', steer: '追加指令', interrupt: '中断',
  resume: '恢复', tool: '工具调用', result: '结果', resource: '资源调度',
  status: '状态', error: '错误'
};
const states = {
  pass: ['通过', 'good'], fail: ['未通过', 'bad'], unknown: ['未验证', ''],
  done: ['已完成', 'good'], failed: ['失败', 'bad'], running: ['执行中', 'active']
};

function badge(status) {
  const [label, color] = Object.hasOwn(states, status) ? states[status] : states.unknown;
  return `<span class="badge ${color}">${label}</span>`;
}

function time(ms, full = false) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.valueOf())) return '—';
  const pad = n => String(n).padStart(2, '0');
  const date = [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(pad).join('-');
  const clock = [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(':');
  return full ? `${date} ${clock}` : `${clock}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function eventRow({ time: ms, kind, text }) {
  const label = Object.hasOwn(kinds, kind) ? kinds[kind] : kind || '事件';
  const color = kind === 'result' ? 'good' : kind === 'error' ? 'bad' : '';
  return `<li class="${color}"><header><time title="${time(ms, true)}">${time(ms)}</time>
    <b>${escape(label)}</b></header><p>${escape(text)}</p></li>`;
}

function taskRow({ id, title, status, events = [] }, index) {
  return `<details${index === 0 ? ' open' : ''}>
    <summary><span class="id">#${escape(id)}</span><strong>${escape(title)}</strong>
      ${badge(status)}</summary>
    ${events.length ? `<ol>${events.map(eventRow).join('')}</ol>` : '<p class="empty">暂无执行记录</p>'}
  </details>`;
}

const css = `
*{box-sizing:border-box}
body{margin:0;color:#1b2032;background:#f8f9fc;overflow-wrap:anywhere;font:14px/1.55 "Inter","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;--brand:#6255e7;--sub:#626a80;--line:#e1e4ec}
main,.bar>div{width:min(1120px,92%);margin:auto}
.bar{background:white;border-bottom:1px solid var(--line)}
.bar>div,header,summary,.checks header,h2{display:flex;align-items:center;gap:10px}
.bar>div{min-height:66px;padding:12px 0;flex-wrap:wrap}
.logo{font-size:21px;letter-spacing:-.85px;font-weight:730}
.provider{margin-left:auto;text-align:right;color:var(--sub)}
h1,h2,p,ol{margin:0}
h1{font-size:26px;letter-spacing:-.6px}
h2{font-size:17px;margin-bottom:12px}
h2 small{font-size:13px;font-weight:500;color:var(--sub)}
.intro{margin:28px 0 20px}
.intro header{justify-content:space-between;flex-wrap:wrap;gap:4px 20px}
.intro p{color:var(--sub);margin-top:4px}
time{font-size:13px;color:var(--sub);font-variant-numeric:tabular-nums;flex:none}
.metrics,.checks,details{background:white;border:1px solid var(--line);border-radius:12px}
.metrics{display:grid;grid-template-columns:repeat(4,1fr);padding:18px 0;margin-bottom:26px}
.metrics div{padding:0 22px;color:var(--sub);font-size:13px}
.metrics div+div{border-left:1px solid var(--line)}
.metrics b{display:block;color:#1b2032;font-size:26px;line-height:1.35;margin-top:4px;font-variant-numeric:tabular-nums}
.metrics small{font-size:16px;color:var(--sub);font-weight:500}
.columns{display:grid;grid-template-columns:minmax(0,1.8fr) minmax(0,1fr);gap:22px;margin-bottom:40px}
.good{--tone:#087046;--tint:#e5f7ee}
.bad{--tone:#b13240;--tint:#fff0f2}
.active{--tone:var(--brand);--tint:#efedff}
.badge{border-radius:6px;padding:3px 9px;font-size:12px;font-weight:600;white-space:nowrap;background:var(--tint,#f0f2f6);color:var(--tone,var(--sub))}
.checks{padding:0 18px}
.checks section{padding:16px 0}
.checks section+section{border-top:1px solid var(--line)}
.checks header{justify-content:space-between}
.checks p{font-size:13px;color:var(--sub);margin-top:6px}
details{margin-bottom:10px}
summary{cursor:pointer;list-style:none;padding:15px 18px;border-radius:12px}
summary::-webkit-details-marker{display:none}
summary:hover{background:#fafaff}
summary:focus-visible{outline:2px solid var(--brand)}
summary strong{flex:1}
summary::after{content:"";width:7px;height:7px;border:solid var(--sub);border-width:0 1.5px 1.5px 0;transform:rotate(45deg);margin:-3px 2px 0 4px;flex:none}
[open] summary::after{transform:rotate(225deg);margin-top:4px}
.id{color:var(--brand);font-weight:650;max-width:26%}
ol{border-top:1px solid var(--line);padding:20px 20px 20px 26px;list-style:none}
li{position:relative;padding-left:20px}
li:not(:last-child){padding-bottom:19px}
li:not(:last-child)::before{content:"";position:absolute;left:0;top:10px;height:100%;border-left:1px solid var(--line)}
li::after{content:"";position:absolute;top:6px;left:-3px;width:7px;height:7px;background:var(--tone,var(--brand));border-radius:50%;box-shadow:0 0 0 3px white}
li b{font-size:13px;color:var(--tone,var(--brand))}
li p,.checks p{white-space:pre-wrap}
li p{margin-top:4px}
.empty{padding:20px;color:var(--sub);text-align:center}
@media(max-width:820px){.columns{grid-template-columns:minmax(0,1fr)}.metrics div{padding:0 12px}}
@media(max-width:580px){
  .metrics{grid-template-columns:repeat(2,1fr);row-gap:16px}
  .metrics div:nth-child(odd){border:none}
  .metrics b{font-size:23px}
  .intro{margin:20px 0 16px}
  .provider{font-size:12px}
  summary{padding:14px 12px;gap:7px}
  ol{padding:16px 14px 16px 18px}
  li{padding-left:14px}
}
`;

export function render({ provider, startedAt, peak, editorPeak, checks = [], tasks = [] } = {}) {
  const ratio = (items, status) => items.length
    ? `${items.filter(item => item.status === status).length} <small>/ ${items.length}</small>` : '—';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent 执行记录 · QuestBoard</title><style>${css}</style></head><body>
<div class="bar"><div>
  <svg aria-hidden="true" width="34" height="34" viewBox="0 0 36 36">
    <rect width="36" height="36" rx="10" fill="#6355e9"/>
    <path fill="white" fill-rule="evenodd" d="M10 7h3v3h-3zm13 0h3v3h-3zM13 10h10v3h4v3h3v9h-4v-4h-2v5h-4v-3h-4v3h-4v-5h-2v4H6v-9h3v-3h4zm0 5v4h3v-4zm7 0v4h3v-4z"/>
  </svg>
  <span class="logo">QuestBoard</span><span class="badge active">隔离验证</span>
  <span class="provider">${escape(provider)}</span>
</div></div>
<main>
  <div class="intro">
    <header><h1>Agent 执行记录</h1><time>开始于 ${time(startedAt, true)}</time></header>
    <p>离线快照仅展示公开事件。编辑器通道为模拟资源，未启动真实 UE。</p>
  </div>
  <div class="metrics">
    <div>已完成任务<b>${ratio(tasks, 'done')}</b></div>
    <div>任务并发峰值<b>${escape(peak ?? '—')}</b></div>
    <div>模拟编辑器并发峰值<b>${escape(editorPeak ?? '—')}</b></div>
    <div>检查通过<b>${ratio(checks, 'pass')}</b></div>
  </div>
  <div class="columns">
    <section><h2>任务时间线 <small>${tasks.length}</small></h2>
      ${tasks.length ? tasks.map(taskRow).join('') : '<p class="empty">暂无任务</p>'}
    </section>
    <section><h2>验证结果</h2><div class="checks">
      ${checks.length ? checks.map(check => `<section>
        <header><strong>${escape(check.label)}</strong>${badge(check.status)}</header>
        ${check.note ? `<p>${escape(check.note)}</p>` : ''}
      </section>`).join('') : '<p class="empty">暂无验证结果</p>'}
    </div></section>
  </div>
</main></body></html>`;
}
