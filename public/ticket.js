import { tr, en, categoryLabel, message } from './i18n.js';
import {
  $,
  actorLabel,
  centerRequest,
  projectLabel,
  ticketText,
  esc,
  icon,
  state as s,
  api,
  priorities,
  categoryOptions,
  category,
  priority,
  status,
  assignment,
  when,
  remaining,
  ticketNo,
  panel,
  options,
  show,
  report,
  toast,
  copy,
} from './ui.js';
import { help } from './button-help.js';
import { agentGuide, taskPrompt } from './prompt.js';
import { bindStandards, selectedStandards } from './standards.js';

let current;
let detailRequest = 0;
// Scope attachments to the live input. A cancelled draft must never leak into another action.
const attachments = new WeakMap();
const eventNames = {
  create: tr('创建需求', 'Created ticket'),
  edit: tr('修改需求', 'Edited ticket'),
  claim: tr('接单', 'Claimed'),
  progress: tr('更新进度', 'Updated progress'),
  release: tr('释放需求', 'Released ticket'),
  submit: tr('提交成果', 'Submitted work'),
  merge: tr('合入正式分支', 'Merged into target branch'),
  accept: tr('验收通过', 'Accepted'),
  reopen: tr('重新打开', 'Reopened'),
  comment: tr('评论', 'Commented'),
  expire: tr('接单超时', 'Claim expired'),
};
const buttons = {
  progress: tr('更新进度', 'Update progress'),
  release: tr('释放需求', 'Release ticket'),
  submit: tr('提交成果', 'Submit work'),
  comment: tr('添加评论', 'Add comment'),
  reopen: tr('重新打开', 'Reopen'),
};
function tokenKey(t) {
  return 'qbClaim:' + t.id + ':' + t.events.findLast((e) => e.action === 'claim')?.id;
}
function images(attachments) {
  if (!attachments.length) return '';
  return `<div class="gallery">${attachments
    .map(
      (
        img,
      ) => `<button type="button" data-do="preview" data-id="${img.id}" data-name="${esc(img.name)}" title="${esc(img.name)}">
    <img alt="${esc(img.name)}" src="/api/images/${img.id}?thumb=1"></button>`,
    )
    .join('')}</div>`;
}
function uploader(label) {
  return `<div class="upload"><b>${label}</b><label id="drop">${icon('ImagePlus', 19)}${tr('点击上传、拖入或粘贴图片', 'Choose, drop or paste images')}
    <small>${tr('PNG / JPG / WebP · 每次最多 6 张，单张 8 MB', 'PNG / JPG / WebP · Up to 6 images, 8 MB each')}</small>
    <input type="file" multiple accept="image/jpeg,image/png,image/webp" aria-label="${tr('上传图片', 'Upload images')}"></label>
    <div id="previews"></div></div>`;
}
function previews() {
  const files = attachments.get($('#drop'));
  $('#previews').innerHTML = files
    .map(
      (f, i) => `<button type="button" data-do="remove" data-id="${i}" title="${tr('移除', 'Remove')} ${esc(f.name)}">
    <img alt="${esc(f.name)}" src="${f.src}">${icon('X', 14)}</button>`,
    )
    .join('');
}
export function readImage(file) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type))
    throw new Error(tr('请选择 PNG、JPG 或 WebP 图片', 'Choose a PNG, JPG or WebP image.'));
  if (file.size > 8 * 1024 * 1024) throw new Error(tr('单张图片请控制在 8 MB 以内', 'Each image must be 8 MB or smaller.'));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ src: reader.result, name: file.name });
    reader.onerror = () => reject(new Error(tr('文件读取失败', 'Could not read this file.')));
    reader.readAsDataURL(file);
  });
}
async function attach(input) {
  const drop = $('#drop');
  if (!drop || !input.length) return;
  const files = attachments.get(drop) || [];
  attachments.set(drop, files);
  const pending = Number(drop.dataset.pending || 0);
  if (input.length + pending + files.length > 6) return report(new Error(tr('单次最多上传 6 张', 'Attach up to six images at once.')));
  drop.dataset.pending = pending + input.length;
  drop.classList.add('busy');
  try {
    const next = await Promise.all([...input].map(readImage));
    if (!drop.isConnected || !panel.open) return;
    files.push(...next);
    previews();
    panel.querySelector('.error')?.remove();
  } catch (err) {
    if (drop.isConnected) report(err);
  } finally {
    drop.dataset.pending -= input.length;
    drop.classList.toggle('busy', Number(drop.dataset.pending) > 0);
  }
}
panel.addEventListener('change', (e) => {
  if (e.target.type === 'file') {
    attach([...e.target.files]);
    e.target.value = '';
  }
});
panel.addEventListener('paste', (e) => {
  if (e.clipboardData.files.length && $('#drop')) {
    e.preventDefault();
    attach(e.clipboardData.files);
  }
});
panel.addEventListener('dragover', (e) => {
  if (e.dataTransfer.types.includes('Files')) {
    e.preventDefault();
    $('#drop')?.classList.add('drag');
  }
});
panel.addEventListener('dragleave', (e) => {
  if (!panel.contains(e.relatedTarget)) $('#drop')?.classList.remove('drag');
});
panel.addEventListener('drop', (e) => {
  e.preventDefault();
  $('#drop')?.classList.remove('drag');
  attach(e.dataTransfer.files);
});

function actions(title, back) {
  return `<div class="actions"><button type="button" data-do="${back ? 'back' : 'close'}" class="control">${tr('取消', 'Cancel')}</button><button class="primary">${title}</button></div>`;
}
const restartNotice = tr('后台版本较旧。请在运行中的任务结束后重启 QuestBoard，再刷新页面。', 'The server is outdated. When active jobs finish, restart QuestBoard and refresh the page.');
function confirmDelete(t) {
  if (t.reopenReason === undefined) throw new Error(restartNotice);
  show(
    en ? `Delete ticket ${ticketNo(t.id)}?` : `删除需求 ${ticketNo(t.id)}？`,
    `<form class="content" data-kind="delete">
      <b>${esc(ticketText(t.title))}</b>
      <p>${tr('这条需求及其动态、附件和执行记录将从看板和控制中心移除，无法在看板中恢复。', 'This removes the ticket, activity, attachments and job history from the board and Agent Center. You cannot undo this in QuestBoard.')}</p>
      <div class="actions">
        <button type="button" class="control" data-do="back" autofocus>${tr('取消', 'Cancel')}</button>
        <button class="primary danger">${tr('确认删除', 'Delete ticket')}</button>
      </div>
    </form>`,
  );
}
function reasonField(reason) {
  return `<label>${tr('本轮问题描述', 'Revision notes')}<textarea name="reopenReason" rows="4" maxlength="20000" required autofocus>${esc(reason)}</textarea></label>`;
}
function editReason(t) {
  if (t.reopenReason === undefined) throw new Error(restartNotice);
  show(
    tr('编辑问题描述', 'Edit revision notes'),
    `<form class="content" data-kind="edit">
      <div class="context">${ticketNo(t.id)} ${esc(ticketText(t.title))}</div>
      ${reasonField(t.reopenReason)}
      ${t.reopenImages ? `<input type="hidden" name="imageTarget" value="reopen">
        ${images(t.reopenImages)}${uploader(tr('追加本轮参考图', 'Add references for this revision'))}` : ''}
      ${actions(tr('保存修改', 'Save changes'), true)}
    </form>`,
  );
}
const external = id => id === 'mcp' || id?.startsWith('mcp.');
const providerNames = new Map([['codex', 'Codex'], ['mcp', 'MCP']]);
const providerName = id => providerNames.get(id) || id;

// A temporarily unavailable registry must not block ordinary edits or clear an assignment.
async function providerOptions(field, ticket) {
  const current = ticket?.provider || '';
  try {
    const { providers, external: clients = [] } = await api('providers');
    if (!field.isConnected) return;
    const choices = [...providers];
    if (!ticket?.version && !ticket?.historyDraft && !s.demo) {
      choices.push(...clients);
      if (!clients.some(p => p.id === 'mcp')) choices.push({ id: 'mcp', name: 'MCP' });
    }
    field.replaceChildren(new Option(tr('不限平台', 'Any provider'), ''));
    for (const { id, name } of choices) {
      providerNames.set(id, name);
      field.add(new Option(external(id)
        ? name + tr(' · 外部接单', ' · External') : name, id));
    }
    if (current && !choices.some(p => p.id === current)) {
      field.add(new Option(current + tr(' · 不可用', ' · Unavailable'), current));
    }
    field.value = current;
    field.disabled = false;
  } catch {
    field.title = tr('暂时无法获取平台列表，保留原选择。', 'Provider list unavailable. Your current choice is unchanged.');
  }
}
export function editor(t, draft) {
  const cats = categoryOptions(s.tickets);
  const reason = t?.reopenReason;
  show(
    draft ? tr('编辑草稿', 'Edit draft') : t ? tr('编辑需求', 'Edit ticket') : tr('新建需求', 'New ticket'),
    `<form class="content" data-kind="${draft ? 'draft' : t ? 'edit' : 'create'}">
    <div class="context">${icon('Gamepad2')}${esc(projectLabel())}<span>·</span>${esc(actorLabel(s.user))}</div>
    <label>${tr('标题', 'Title')} <input maxlength="160" name="title" value="${esc(ticketText(t?.title || ''))}" ${reason ? '' : 'autofocus'} required placeholder="${tr('简明描述要解决的问题', 'Summarize the issue or goal')}"></label>
    <div class="fields ticket-fields">
      <label>${tr('分类', 'Category')}<input name="category" list="categories" maxlength="32" value="${esc(categoryLabel(t?.category || s.filters.category || ''))}" placeholder="${tr('选择或输入分类', 'Choose or enter a category')}" autocomplete="off"></label>
      <datalist id="categories">${options(cats.map(categoryLabel))}</datalist>
      <label>${tr('优先级', 'Priority')}<select name="priority">${Object.entries(priorities)
        .map(
          ([k, v]) =>
            `<option value="${k}" ${(t?.priority || s.filters.priority || 'P2') === k ? 'selected' : ''}>${k} · ${v}</option>`,
        )
        .join('')}</select></label>
      <label ${draft ? 'hidden' : ''}>${tr('Agent 平台', 'Agent provider')}<select name="provider" disabled>
        <option>${esc(t?.provider ? providerName(t.provider) : tr('不限平台', 'Any provider'))}</option>
      </select></label>
    </div>
    ${reason ? reasonField(reason) + images(t.reopenImages || []) : ''}
    <label>${reason ? tr('原需求描述', 'Original description') : tr('需求描述', 'Description')}<textarea name="description" rows="4" maxlength="20000" required placeholder="${tr('描述当前问题、期望效果与需要保留的行为…', 'Describe the issue, the desired result and what should stay the same…')}">${esc(ticketText(t?.description || ''))}</textarea></label>
    <label>${tr('验收标准', 'Acceptance criteria')} <small>${tr('选填', 'Optional')}</small><textarea name="acceptance" rows="2" maxlength="20000" placeholder="${tr('怎样验证需求已完成？', 'How should the result be verified?')}">${esc(ticketText(t?.acceptance || ''))}</textarea></label>
    ${draft ? draft.choices : images(t?.images || []) + uploader(reason ? tr('追加原需求参考图', 'Add references to the original ticket') : t ? tr('追加参考图', 'Add references') : tr('参考图', 'Reference images'))}
    ${actions(draft ? tr('保存草稿', 'Save draft') : t ? tr('保存修改', 'Save changes') : tr('创建需求', 'Create ticket'), !draft && t)}
  </form>`,
  );
  if (draft) panel.querySelector('form')._draft = draft;
  else providerOptions(panel.querySelector('select[name=provider]'), t);
}
function composer(kind) {
  const verify = kind === 'submit';
  const title = kind === 'reopen' && current.status === 'review' ? tr('退回修改', 'Request changes') : buttons[kind];
  const prompt = {
    submit: tr('说明完成了什么、修改位置、遗留问题或提交号…', 'Describe changes, affected files, outstanding issues and commits…'),
    progress: tr('记录当前进度、关键发现或阻塞问题…', 'Share your progress, findings or blockers…'),
    comment: tr('补充信息或贴入截图…', 'Add details or paste screenshots…'),
    reopen: tr('说明需要返工的原因和预期结果…', 'Explain what needs to change and the expected result…'),
    release: tr('说明未完成的工作和下一步（选填）', 'Describe remaining work and next steps (optional)'),
  };
  show(
    title,
    `<form class="content" data-kind="${kind}">
    <div class="context">${ticketNo(current.id)} ${esc(ticketText(current.title))}</div>
    ${current.status === 'active' && kind !== 'comment' ? `<div class="context"><small id="lease">${tr('租约剩余', 'Claim expires in')} ${remaining(current)}</small><button type="button" class="link" data-do="heartbeat">${tr('续期', 'Renew')}</button></div>` : ''}
    <label>${verify ? tr('完成说明', 'Summary') : kind === 'reopen' ? tr('本轮问题描述', 'Revision notes') : tr('内容', 'Message')}<textarea name="text" rows="5" maxlength="20000" autofocus placeholder="${prompt[kind]}" ${['release', 'comment'].includes(kind) ? '' : 'required'}></textarea></label>
    ${verify ? `<label>${tr('验证结果', 'Verification')}<textarea name="verification" rows="3" maxlength="20000" placeholder="${tr('记录实际测试结果及未验证项…', 'Describe what you tested and what remains unverified…')}"></textarea></label>` : ''}
    ${kind === 'reopen' ? uploader(tr('本轮参考图（选填）', 'References for this revision (optional)')) : ''}
    ${['comment', 'submit', 'progress'].includes(kind) ? uploader(tr('附件', 'Attachments')) : ''}
    ${actions(verify ? tr('提交验收', 'Submit for review') : title, true)}</form>`,
  );
}
function controls(t) {
  if (t.dispatchStatus)
    return `<button class="primary" data-do="ac-open" data-id="${t.id}">${icon('PanelsTopLeft')}${tr('查看执行任务', 'View job')}</button>`;
  const versions = `<button class="control" data-do="ac-work" data-id="${t.id}">${icon('GitBranch')}${tr('工程与版本', 'Project & versions')}${help('wb-view')}</button>`;
  if ((t.version || t.historyDraft) && t.status === 'open')
    return `<button class="control" data-do="edit">${tr('编辑', 'Edit')}</button>${t.version ? versions : ''}
      <button class="primary" data-do="ac-dispatch" data-id="${t.id}">${icon('Bot')}${tr('分派任务', 'Dispatch')}${help('ac-dispatch')}</button>`;
  if (t.version && t.status === 'review') {
    const locked = t.version.operation || ['testing','preparing','loading','checking','publishing','fixing'].includes(t.version.state);
    const view = t.version.buildPending ? tr('查看并重试主工程编译', 'Review and retry main build') : tr('查看合入进度', 'View integration');
    return (locked ? '' : `<button class="control" data-do="reopen">${tr('退回修改', 'Request changes')}</button>`) +
      `<button class="primary" data-do="ac-work" data-id="${t.id}">${icon('GitBranch')}${view}${t.version.buildPending ? '' : help('wb-view')}</button>`;
  }
  if (t.status === 'open')
    return `<button class="control" data-do="edit">${tr('编辑', 'Edit')}</button>
    <button class="control" data-do="claim" title="${tr('使用当前浏览器身份接单', 'Claim with your browser identity')}">${tr('我来接单', 'Claim')}${help('claim')}</button>
    ${external(t.provider) ? '' : `<button class="control" data-do="ac-dispatch" data-id="${t.id}">${icon('Bot')}${tr('分派任务', 'Dispatch')}${help('ac-dispatch')}</button>`}
    <button class="primary" data-do="delegate" title="${tr('复制这条需求的接单指令', 'Copy the prompt for this ticket')}">${icon('Copy')}${t.kind === 'setup' ? tr('复制初始化提示词', 'Copy setup prompt') : tr('复制给 Agent', 'Copy for agent')}${help('delegate')}</button>`;
  if (t.status === 'active') {
    if (t.leaseUntil === null && !t.dispatchStatus)
      return `<button class="control" data-do="ac-open" data-id="${t.id}">${tr('接单超时，前往控制中心处理', 'Claim expired · Open control center')}</button>`;
    if (t.agent !== s.user || !localStorage.getItem(tokenKey(t)))
      return `<small>${tr('由接单端更新进度和提交成果', 'Only the claimant can update progress or submit work.')}</small>`;
    return `<button class="flat" data-do="release">${tr('释放', 'Release')}</button><button class="control" data-do="heartbeat">${tr('续期', 'Renew')}</button>
      <button class="control" data-do="progress">${tr('更新进度', 'Update progress')}${help('progress')}</button><button class="primary" data-do="submit">${tr('提交成果', 'Submit work')}</button>`;
  }
  return `${t.hasHistory ? `<button class="control" data-do="ac-history" data-id="${t.id}">${icon('History')}${tr('需求历史', 'Ticket history')}${help('wb-history-ticket')}</button>` : ''}
    <button class="control" data-do="reopen">${t.status === 'review' ? tr('退回修改', 'Request changes') : tr('重新打开', 'Reopen')}</button>
    ${t.status === 'review' ? `<button class="primary" data-do="accept">${icon('Check')}${tr('验收通过', 'Accept')}</button>` : ''}`;
}
function result(event) {
  return `<p>${esc(event.action === 'merge' ? message(event.text) : ticketText(event.text))}</p>${event.verification ? `<b>${tr('验证结果', 'Verification')}</b><p>${esc(ticketText(event.verification))}</p>` : ''}${images(event.images)}`;
}
function draw(t) {
  current = t;
  const editable = t.status === 'open' && !t.dispatchStatus;
  const delivery = t.result && t.events.findLast((e) => e.action === 'submit');
  const reopen = t.events.findLast(e => e.action === 'reopen');
  show(
    `<span class="num">${ticketNo(t.id)}</span>${status(t.status)}<button class="flat square" title="${tr('复制需求链接', 'Copy ticket link')}" data-do="link">${icon('Link2')}</button>`,
    `<div class="content">
    <h2>${esc(ticketText(t.title))}</h2>
    <div class="meta">${category(t.category)}${priority(t.priority)}${assignment(t)}
      ${t.leaseUntil && !t.dispatchStatus ? `<small id="lease">${tr('租约剩余', 'Claim expires in')} ${remaining(t)}</small>` : ''}</div>
    <small>${esc(actorLabel(t.creator))} ${tr('创建于', '·')} ${when(t.createdAt)} · ${esc(projectLabel())}${t.provider ? ` · ${tr('Agent 平台', 'Provider')} · ${esc(providerName(t.provider))}` : ''}</small>
    ${t.origin ? `<p><button class="link" data-do="chat" data-id="${t.origin.chat}" data-turn="${t.origin.turn}">${icon('MessagesSquare')}${tr('查看设计对话', 'View design chat')}${help('origin')}</button>
      ${t.origin.suggested.length ? tr(' · 建议前置需求 ', ' · Suggested prerequisites ') + t.origin.suggested.map(ticketNo).join(', ') : ''}</p>` : ''}
    ${editable && !t.version && external(t.provider) ? `<p class="ac-alert">${tr('等待外部 Agent 通过 MCP 接单。要改为看板分派，请编辑需求并切换平台。', 'Waiting for an external agent to claim this ticket via MCP. To dispatch from the board, edit the ticket and change its provider.')}</p>` : ''}
    ${t.version?.buildPending ? `<p class="ac-alert">${tr('改动已合入，主工程编译尚未通过。可在「工程与版本」重试编译，或分派返工修复代码。', 'Merged. The main project build is pending. Retry the build in Project & versions or dispatch a revision to fix the code.')}</p>` : ''}
    ${editable && t.historyDraft ? `<p class="ac-alert">${tr('请在控制中心手动分派冲突协调需求。Agent 交付后，请复核所有差异，独立验证并手动合入。', 'Dispatch this conflict ticket manually in Agent Center. Review every change the agent delivers, verify separately and merge manually.')}</p>` : ''}
    ${t.version?.source ? `<p class="ac-alert">${tr('合并需求 · 关联', 'Merge ticket · Linked to')} <button class="link" data-do="detail" data-id="${t.version.source}">${ticketNo(t.version.source)}</button></p>` : ''}
    ${t.version?.repairTicket ? `<p class="ac-alert">${tr('等待合并协调', 'Awaiting conflict resolution in')} <button class="link" data-do="detail" data-id="${t.version.repairTicket}">${ticketNo(t.version.repairTicket)}</button></p>` : ''}
    ${reopen ? `<section class="rework">
      <h3>${tr('本轮问题描述', 'Revision notes')}${editable ? `<button class="link" data-do="edit-reason">${tr('编辑问题描述', 'Edit revision notes')}</button>` : ''}</h3>
      <p>${esc(reopen.text)}</p>${images(reopen.images)}
    </section>` : ''}
    <h3>${reopen ? tr('原需求描述', 'Original description') : tr('需求描述', 'Description')}</h3><p>${esc(ticketText(t.description))}</p>
    ${images(t.images)}
    ${t.acceptance ? `<h3>${tr('验收标准', 'Acceptance criteria')}</h3><p>${esc(ticketText(t.acceptance))}</p>` : ''}
    ${editable && !t.version && !t.historyDraft ? `<div class="standards" data-copy role="group" aria-label="${tr('手动接单制作标准', 'Standards for manual claims')}" hidden></div>` : ''}
    ${delivery ? `<section class="delivery"><h3>${tr('交付结果', 'Delivery')}</h3>${result(delivery)}</section>` : ''}
    <h3>${tr('动态记录', 'Activity')}</h3>
    <div class="history">${[...t.events]
      .reverse()
      .map(
        (e) => `<article>
      <div><b>${esc(actorLabel(e.actor))}</b><span>${eventNames[e.action]}</span><time>${when(e.createdAt)}</time></div>
      ${delivery === e || reopen === e ? '' : result(e)}</article>`,
      )
      .join('')}</div>
    </div><div class="actions footer"><button class="flat" data-do="comment">${icon('MessageSquare')}${tr('评论', 'Comment')}</button>
      ${editable && !t.version ? `<button class="flat danger" data-do="delete" title="${tr('删除需求', 'Delete ticket')}">${icon('Trash2')}${tr('删除', 'Delete')}</button>` : ''}
      <span class="spacer"></span>${controls(t)}</div>`,
    'detail',
  );
  if (editable && !t.version && !t.historyDraft) bindStandards(panel, t.project, t.category);
}
export function resetPanel() {
  ++detailRequest;
  current = null;
  panel.innerHTML = '';
}
export async function detail(id) {
  const seq = ++detailRequest;
  const source = panel.firstElementChild;
  const t = await api('tickets/' + id);
  if (seq === detailRequest && source === panel.firstElementChild && s.project === t.project) draw(t);
}
export function updateLease() {
  const lease = $('#lease');
  if (lease && current)
    lease.textContent =
      Date.now() < current.leaseUntil ? tr('租约剩余 ', 'Claim expires in ') + remaining(current) : tr('租约已过期，请先核实接单状态', 'Claim expired. Check the ticket status before continuing.');
}
export async function refreshDetail() {
  if (!panel.open || !current || !panel.classList.contains('detail')) return;
  const next = s.tickets.find((t) => t.id === current.id);
  if (!next || next.revision !== current.revision || next.dispatchStatus !== current.dispatchStatus) {
    const before = current;
    const t = await api('tickets/' + current.id).catch(error => {
      if (error.status !== 404) throw error;
      return null;
    });
    if (before !== current || !panel.open || !panel.classList.contains('detail')) return;
    if (!t) {
      panel.close();
      return toast(tr('这条需求已被删除', 'This ticket was deleted.'));
    }
    const scroll = panel.scrollTop;
    draw(t);
    panel.scrollTop = scroll;
  }
}

async function instructions(t) {
  const project = t?.project ?? s.project;
  // Capture the selection before looking up the private folder for a setup ticket.
  const standards = selectedStandards(panel);
  const setup = t?.kind === 'setup' ? t : null;
  const cwd = setup ? (await centerRequest('?project=' + project)).settings.cwd : '';
  if (setup && (!panel.open || current !== t || s.project !== project))
    throw new Error(tr('需求已变更，请重新打开后复制', 'Ticket changed. Reopen it and copy the prompt again.'));
  const prompt = taskPrompt({
    lang: en ? 'en' : 'zh',
    setup,
    cwd,
    project,
    name: s.projects.find(p => p.id === project).name,
    category: t?.category ?? $('#scope')?.value,
    standards,
    ticket: t?.id,
    port: location.port || '80',
    guide: s.guide || agentGuide,
  });
  if (!external(t?.provider)) return prompt;
  const config = `node mcp.mjs --project ${project} --actor NAME --ticket ${t.id}` +
    (t.provider === 'mcp' ? '' : ` --provider ${t.provider}`);
  const lead = en
    ? `Use QuestBoard MCP for this ticket. Check the project folder, permissions and connected MCP server before starting. If the client is not configured, stop and ask the user to configure it first. Run from the QuestBoard folder and replace NAME with a unique agent name.\n${config}`
    : `这条需求通过 QuestBoard MCP 接单。开始前核对工程目录、权限和接入的 MCP 服务。如客户端尚未配置，请停下让用户先完成配置。配置示例（工作目录为 QuestBoard，NAME 替换为独立 Agent 名称）\n${config}`;
  const steps = en
    ? `Read questboard_read({ticket:${t.id}}). Claim with questboard_claim({ticket:${t.id},revision}) using the latest revision. Stop if the claim fails. Use the same MCP process for questboard_image, questboard_progress, questboard_heartbeat before lease expiry, and questboard_submit or questboard_release.`
    : `先用 questboard_read({ticket:${t.id}}) 核对需求，用最新 revision 调用 questboard_claim({ticket:${t.id},revision})，接单失败即停止。通过同一 MCP 进程使用 questboard_image 查看图片、questboard_progress 更新进度，在租约到期前用 questboard_heartbeat 续期，最后用 questboard_submit 提交验收或用 questboard_release 释放。`;
  return [lead, steps, prompt].join('\n\n');
}
export function guide() {
  if (s.demo) return show(tr('离线演示', 'Offline demo'), `<div class="content">${tr('仅支持控制中心的模拟分派。', 'Use simulated dispatch in Agent Center for this demo.')}</div>`);
  const command = `node agent.mjs`;
  const scopes = [...new Set(s.tickets.filter((t) => t.status === 'open').map((t) => t.category))];
  show(
    tr('Agent 接入', 'Connect agent'),
    `<div class="content guide"><div class="context">${icon('Gamepad2')}${esc(projectLabel() || tr('请先创建项目', 'Create a project first'))} · ID ${s.project}</div>
    <p>${tr('把接单指令交给能访问本机服务的 Agent。每个 Agent 使用独立名称，一次领取一条需求。', 'Send the instructions to an agent with access to this local server. Each agent should use a unique name and claim one ticket at a time.')}</p>
    <div class="scope"><select id="scope" aria-label="${tr('接单范围', 'Claim scope')}"><option value="">${tr('全部分类', 'All categories')}</option>${options(scopes, s.filters.category, categoryLabel)}</select>
      <button class="primary" data-do="instructions" ${s.project ? '' : 'disabled'}>${icon('Copy')}${tr('复制接单指令', 'Copy instructions')}${help('instructions')}</button></div>
    <div class="standards" data-copy role="group" aria-label="${tr('手动接单制作标准', 'Standards for manual claims')}" hidden></div>
    <h3>${tr('MCP 接单', 'Claim via MCP')}</h3><p>${tr('在外部 Agent 中将下列命令配置为本地 stdio 服务，工作目录为 QuestBoard。用独立名称替换 Art-01。命名平台和单条需求配置见 docs/MCP.md。', 'Configure the command below as a local stdio server in your agent, with QuestBoard as the working folder. Replace Art-01 with a unique name. See docs/MCP.md for named providers and ticket scope.')}</p>
    <pre>node mcp.mjs --project ${s.project} --actor Art-01</pre>
    <h3>${tr('命令行接单', 'Claim from the command line')}</h3><p>${tr('在 QuestBoard 根目录运行。用独立名称替换 Art-01。', 'Run this in the QuestBoard root folder. Replace Art-01 with a unique agent name.')}</p>
    <pre>${command} claim-next --project ${s.project} --actor Art-01<span id="categoryArg"></span></pre>
    <h3>${tr('回填结果', 'Submit results')}</h3><p>${tr('用领取返回的 id 和 token 替换占位符。实际使用时可将 token 存入环境变量 QUESTBOARD_TOKEN 并省略该参数。', 'Use the ID and token from the claim response. To keep the token out of the command, set QUESTBOARD_TOKEN and omit the --token argument.')}</p>
    <pre>${command} submit ID --actor Art-01 --token TOKEN --text "${tr('完成说明', 'Summary')}" --verification "${tr('测试结果', 'Test results')}" --image "${tr('预览.png', 'preview.png')}"</pre>
    <p>${tr('租约为 60 分钟。长任务请定期执行 heartbeat 或 progress，超时将回到待接单队列。', 'Claims expire after 60 minutes. Run heartbeat or progress regularly to renew a claim, or the ticket will return to the open queue.')}</p>
    <h3>${tr('本机 API', 'Local API')}</h3><pre>GET ${location.origin}/api/tickets?project=${s.project}&amp;status=open</pre>
    <p>${tr('仅供受信任的本机协作。这里的复制指令用于手动接单。要分派任务，请使用 Agent 控制中心。接单与回填说明见', 'For trusted local use only. These instructions are for manual claims. To dispatch jobs, use Agent Center. See the agent guide at')} <code>${esc(s.guide || agentGuide)}</code>${tr('。', '.')}</p></div>`,
  );
  const scope = $('#scope');
  const setCategory = bindStandards(panel, s.project);
  function updateCommand() {
    const category = scope.value;
    setCategory(category);
    $('#categoryArg').textContent = category ? " --category '" + category.replaceAll("'", "''") + "'" : '';
  }
  scope.addEventListener('change', updateCommand);
  updateCommand();
}
async function transition(action, body = {}) {
  const t = current;
  const source = panel.firstElementChild;
  const payload = { actor: s.user, ...body };
  if (['claim', 'edit', 'delete', 'accept', 'reopen'].includes(action)) payload.revision = t.revision;
  if (['progress', 'release', 'submit', 'heartbeat'].includes(action))
    payload.token = localStorage.getItem(tokenKey(t));
  const next = await api(`tickets/${t.id}/${action}`, payload);
  if (action === 'claim') {
    localStorage.setItem(tokenKey(next), next.token);
    delete next.token;
  } else if (['release', 'submit'].includes(action)) localStorage.removeItem(tokenKey(t));
  if (!panel.open || current?.id !== t.id || source !== panel.firstElementChild) return;
  if (action === 'delete') {
    panel.close();
    toast(en ? `Deleted ticket ${ticketNo(t.id)}` : `已删除需求 ${ticketNo(t.id)}`);
  } else if (action === 'heartbeat') {
    current = next;
    $('#lease').textContent = tr('续期成功 · 剩余 60 分钟', 'Claim renewed · 60 min left');
  } else draw(next);
}
export async function submitForm(form) {
  if ($('#drop.busy')) throw new Error(tr('正在读取图片，请稍候', 'Please wait while the images load.'));
  const kind = form.dataset.kind;
  const payload = Object.fromEntries(new FormData(form));
  const files = attachments.get(form.querySelector('#drop'));
  if (files?.length) payload.images = files.map((f) => ({ name: f.name, data: f.src.split(',')[1] }));
  if ('category' in payload) {
    // Datalist fields display translated labels. Preserve the API keys and custom categories on save.
    const label = payload.category.trim();
    const original = current?.category ?? s.filters.category;
    if (!label) payload.category = '其他';
    else if (original && categoryLabel(original) === label) payload.category = original;
    else if (en) {
      const known = categoryOptions(s.tickets);
      if (!known.includes(label)) payload.category = known.find(name => categoryLabel(name) === label) || label;
    }
  }
  // An adapter may have been removed. Editing ticket text should not require registering it again.
  if (kind === 'draft') return form._draft.save(payload, new FormData(form));
  if (kind === 'edit' && payload.provider === current?.provider) delete payload.provider;
  if (en && kind === 'edit' && current) {
    // Editing a different field must not write translated sample copy into storage.
    for (const field of ['title', 'description', 'acceptance']) {
      if (payload[field] === ticketText(current[field])) payload[field] = current[field];
    }
  }
  if (kind === 'create') {
    const t = await api('tickets', { ...payload, creator: s.user, project: s.project });
    if (form.isConnected && panel.open) draw(t);
    return true;
  }
  await transition(kind, payload);
}
export async function ticketAction(btn, refresh) {
  const { do: act, id, name } = btn.dataset;
  switch (act) {
    case 'remove':
      attachments.get($('#drop')).splice(Number(id), 1);
      return previews();
    case 'preview': {
      const viewer = $('#viewer');
      viewer.innerHTML = `<img src="/api/images/${id}" alt="${esc(name)}"><div><span>${esc(name)}</span>
        <a href="/api/images/${id}" download="${esc(name)}">${icon('Download')}${tr('下载原图', 'Download original')}</a>
        <button class="flat square" data-do="hide" aria-label="${tr('关闭预览', 'Close preview')}">${icon('X', 20)}</button></div>`;
      return viewer.showModal();
    }
    case 'hide':
      return $('#viewer').close();
    case 'link':
      return copy(`${location.origin}/?project=${current.project}&ticket=${current.id}`);
    case 'instructions':
      return copy(await instructions(), tr('已复制接单指令，可发给 Agent', 'Claim instructions copied. Send them to your agent.'));
    case 'delegate':
      if (s.demo) throw new Error(tr('离线演示请使用控制中心的模拟分派', 'Use the simulated agents in Agent Center for this demo.'));
      return copy(await instructions(current), tr('已复制这条需求的接单指令，可发给 Agent', 'Ticket prompt copied. Send it to your agent.'));
    case 'back':
      return detail(current.id);
    case 'delete':
      return confirmDelete(current);
    case 'edit-reason':
      return editReason(current);
    case 'edit':
      return editor(current);
    case 'claim':
    case 'heartbeat':
    case 'accept':
      btn.disabled = true;
      try {
        await transition(act);
        await refresh(true);
      } finally {
        btn.disabled = false;
      }
      break;
    default:
      if (Object.hasOwn(buttons, act)) composer(act);
  }
}
