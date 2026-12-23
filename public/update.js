import { tr, message } from './i18n.js';
import { $, api, esc, icon, panel, report, show, toast } from './ui.js';
import { loadMarkdown, renderMarkdown } from './chat-view.js';

const version = $('#version');
const title = tr('软件更新', 'Software update');
const releases = 'https://github.com/YzQND/QuestBoard/releases/latest';
const request = (path = '', body) => api('update' + path, body, { 'X-QuestBoard-Control': '1' });
const manual = {
  git: tr('这是 Git 工作副本。请先备份数据和本地改动，再通过 Git 更新。', 'This is a Git checkout. Back up your data and local changes, then update with Git.'),
  preview: tr('开发预览仅支持检查更新。请手动更新预览副本。', 'Preview installations can check for updates. Update this copy manually.'),
  platform: tr('一键更新仅支持 Windows，请备份数据后手动升级。', 'One-click updates require Windows. Back up your data before updating manually.'),
  data: tr('当前数据目录需要手动迁移。请先备份数据，再手动升级。', 'This data directory requires a manual upgrade. Back it up before updating.'),
};
let info, checking = false, dismissed;

function badge() {
  const { latest } = info;
  const notify = latest?.available && latest.version !== dismissed;
  version.hidden = false;
  version.innerHTML = `<span>v${esc(info.version)}</span>${icon('CircleArrowUp', 16)}`;
  version.classList.toggle('available', !!notify);
  version.title = title + ' · v' + info.version + (notify ? tr(' · 可更新至 ', ' · Update to ') + 'v' + latest.version : '');
  version.setAttribute('aria-label', version.title);
}

function dialog() {
  const { latest, reason, result } = info;
  const available = latest?.available;
  const showNotes = latest?.notes && (available || latest.version === info.version);
  const check = checking ? tr('正在检查…', 'Checking…') : tr('检查更新', 'Check for updates');
  const status = available ? tr('发现新版本', 'Update available') + ' v' + latest.version
    : latest ? tr('已是最新版本', 'Up to date') : 'QuestBoard';
  show(title, `<div class="content">
    <div class="update-banner">
      <img width="42" height="42" src="/mark.svg" alt="">
      <div><h3>${esc(status)}</h3><small>${tr('当前版本', 'Current version')} v${esc(info.version)}</small></div>
      <button class="control" id="update-check" ${checking ? 'disabled' : ''}>${icon('RefreshCw', 14)}${check}</button>
    </div>
    ${showNotes ? `<section id="update-notes" class="chat-markdown" tabindex="0" aria-label="${tr('更新内容', 'Release notes')}">${esc(latest.notes)}</section>` : ''}
    ${reason ? `<p>${manual[reason]}</p>` : ''}
    ${result ? `<details class="update-result" ${result.ok ? '' : 'open'}>
      <summary>${tr('上次更新', 'Last update')} · ${esc(message(result.message))}</summary>
      ${result.backup ? `<p>${tr('备份位置', 'Backup folder')}<br>${esc(result.backup)}</p>` : ''}
    </details>` : ''}
    <div class="update-settings">
      <label><input type="checkbox" ${info.auto ? 'checked' : ''} ${checking ? 'disabled' : ''} id="update-auto">${tr('自动检查更新', 'Automatically check for updates')}</label>
      <a href="${esc(latest?.url || releases)}" target="_blank" rel="noreferrer">${tr('手动下载', 'Download manually')} ${icon('ExternalLink', 14)}</a>
    </div>
  </div>
  ${available && !reason ? `<div class="actions footer">
    <button class="control" id="update-later">${tr('稍后提醒', 'Remind me later')}</button>
    <button class="primary" id="update-install" ${checking ? 'disabled' : ''}>${tr('立即更新', 'Update now')}</button>
  </div>` : ''}`, 'update-dialog');
  const notes = $('#update-notes');
  if (notes) loadMarkdown().then(() => renderMarkdown(notes, latest.notes, false)).catch(() => {});
  $('#update-check').onclick = () => checkUpdate(false);
  $('#update-auto').onchange = async ({ target }) => {
    target.disabled = true;
    try {
      info = await request('/settings', { auto: target.checked });
    } catch (error) {
      target.checked = info.auto;
      report(error);
    } finally {
      target.disabled = false;
    }
  };
  if ($('#update-install')) {
    $('#update-later').onclick = () => { dismissed = latest.version; badge(); panel.close(); };
    $('#update-install').onclick = () => confirmInstall(latest.version);
  }
}

async function checkUpdate(automatic) {
  checking = true;
  const open = () => panel.open && panel.classList.contains('update-dialog');
  if (open()) dialog();
  let failure;
  try {
    info = await request('/check', { automatic });
    if (!automatic) dismissed = null;
    badge();
  } catch (error) {
    failure = error;
  }
  checking = false;
  if (open()) {
    dialog();
    if (failure) report(failure);
  }
}

function confirmInstall(target) {
  show(tr('更新至 ', 'Update to ') + 'v' + esc(target), `<div class="content">
    <p>${tr('将备份看板数据和配置，安装新版并重启服务。请先保存未提交的内容，更新期间保持启动窗口开启。',
      'QuestBoard will back up your data and settings, install the update and restart. Save any unsent work and keep the launcher open.')}</p>
    <div class="actions"><button class="control" id="update-back">${tr('取消', 'Cancel')}</button>
      <button class="primary" id="update-confirm">${tr('确认更新并重启', 'Update and restart')}</button></div>
  </div>`);
  $('#update-back').onclick = dialog;
  $('#update-confirm').onclick = async () => {
    progress(tr('正在下载并校验更新包、安装依赖…', 'Downloading the update, verifying files and installing dependencies…'));
    try {
      const { id } = await request('/install', { version: target });
      sessionStorage.qbUpdate = id;
      await waitForRestart(id);
    } catch (error) {
      dialog();
      report(error);
    }
  };
}

function progress(text) {
  show(title, `<div class="content"><p role="status">${text}</p></div>`, 'update-progress');
  panel.querySelector('[data-do=close]').hidden = true;
}

async function waitForRestart(id) {
  progress(tr('正在备份并重启看板，请保持启动窗口开启。完成后此页面会自动刷新。', 'Backing up and restarting. Keep the launcher open. This page will refresh automatically.'));
  const until = Date.now() + 300000;
  while (Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    // A brief loss of connection is expected during the restart.
    const state = await request().catch(() => null);
    if (state && !state.installing && (!id || state.result?.id === id)) {
      location.reload();
      return;
    }
  }
  show(title, `<div class="content"><p>${tr('暂时无法确认更新结果。请检查启动窗口，服务恢复后刷新页面。', 'Could not confirm the update. Check the launcher and refresh once the service is running.')}</p>
    <div class="actions"><button id="update-reload" class="control">${tr('刷新页面', 'Refresh page')}</button></div></div>`);
  $('#update-reload').onclick = () => location.reload();
}

export async function initUpdates() {
  info = await request().catch(() => null);
  if (!info) return;
  badge();
  version.onclick = dialog;
  panel.addEventListener('cancel', e => {
    if (panel.classList.contains('update-progress')) e.preventDefault();
  });
  if (info.installing) return waitForRestart();
  if (info.result && info.result.id === sessionStorage.qbUpdate) {
    sessionStorage.removeItem('qbUpdate');
    toast(message(info.result.message), !info.result.ok);
  }
  if (info.auto) checkUpdate(true);
}
