import { $, api, centerRequest, copy, esc, icon, panel, report, show, state, ticketNo, toast } from './ui.js';
import { help } from './button-help.js';
import { en, tr } from './i18n.js';
import { agentGuide, taskPrompt } from './prompt.js';
import { openCenter } from './center.js';

const lang = en ? 'en' : 'zh';
const optional = `<small>${tr('选填', 'Optional')}</small>`;
const engines = ['Unreal Engine 5', 'Unity', 'Godot 4', 'GameMaker', 'Phaser', 'Three.js'];
const genres = en
  ? ['Action RPG', 'Adventure', 'Platformer', 'Puzzle', 'Simulation', 'Strategy', 'Shooter']
  : ['动作角色扮演', '冒险探索', '平台跳跃', '解谜', '模拟经营', '策略', '射击'];
function suggestions(id, values) {
  return `<datalist id="${id}">${values.map(v => `<option value="${esc(v)}"></option>`).join('')}</datalist>`;
}

export function openProject() {
  if (state.demo) return toast(tr('请在常规看板或预览看板中创建项目。', 'Create projects in a regular or preview board.'), true);
  show(tr('新建项目', 'Add project'), `
    <form class="content" data-kind="project" autocomplete="off">
      <div class="project-modes" role="group" aria-label="${tr('项目来源','Project type')}">
        <button type="button" data-mode="new" aria-pressed="true">${icon('Sprout', 19)}${tr('全新项目', 'New game')}${help('project-new')}</button>
        <button type="button" data-mode="existing" aria-pressed="false">${icon('FolderOpen', 19)}${tr('已有项目', 'Existing project')}${help('project-existing')}</button>
      </div>
      <div class="setup-note" id="project-note"></div>
      <div id="project-brief">
        <label>${tr('项目名称', 'Project name')}<input name="name" required maxlength="64" autofocus placeholder="${tr('例如，风之群岛', 'e.g. Windswept Isles')}"></label>
        <div class="fields">
          <label>${tr('开发引擎', 'Game engine')}<input name="engine" type="text" list="engine-options" required maxlength="80" placeholder="Unreal Engine 5">
            ${suggestions('engine-options', engines)}</label>
          <label>${tr('游戏类型', 'Genre')}<input name="genre" type="text" list="genre-options" required maxlength="80" placeholder="${tr('例如，动作冒险', 'e.g. Action adventure')}">
            ${suggestions('genre-options', genres)}</label>
        </div>
        <label>${tr('核心玩法', 'Core gameplay')}${optional}
          <textarea name="idea" rows="2" maxlength="1000" placeholder="${tr('玩家要做什么？例如，在浮岛间滑翔，收集零件修好飞艇。', 'What does the player do? Glide between islands and collect parts to repair an airship.')}"></textarea></label>
      </div>
      <div class="project-path">
        <label for="project-cwd" id="folder-label"></label>
        <div><input id="project-cwd" name="cwd" maxlength="4000" spellcheck="false"
          placeholder="${tr('选择文件夹或粘贴本机绝对路径', 'Browse or enter an absolute path')}">
          <button type="button" class="control" id="choose-folder">${icon('FolderOpen', 16)}${tr('选择文件夹', 'Browse')}</button></div>
        <small id="folder-hint"></small>
      </div>
      <label id="existing-name" hidden>${tr('看板名称', 'Board name')}${optional}
        <input name="alias" maxlength="64" placeholder="${tr('默认使用文件夹名称', 'Defaults to the folder name')}"></label>
      <div class="actions">
        <button type="button" id="blank-project" class="link">${tr('仅建空白看板', 'Blank board only')}${help('project-blank')}</button>
        <span class="spacer"></span><button type="button" class="control" data-do="close">${tr('取消', 'Cancel')}</button>
        <button type="submit" class="primary"></button>
      </div>
    </form>`, 'project-dialog');
  const form = panel.querySelector('form');
  const cwd = form.elements.cwd;
  const picker = $('#choose-folder');
  const paths = { new: '', existing: '' };
  const setMode = mode => {
    if (form.dataset.mode === mode || form.dataset.busy) return;
    if (form.dataset.mode) paths[form.dataset.mode] = cwd.value;
    form.dataset.mode = mode;
    panel.querySelector('.error')?.remove();
    const fresh = mode === 'new';
    for (const button of form.querySelectorAll('[data-mode]')) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    }
    $('#project-brief').hidden = $('#blank-project').hidden = !fresh;
    for (const input of form.querySelectorAll('#project-brief input, #project-brief textarea')) input.disabled = !fresh;
    $('#existing-name').hidden = form.elements.alias.disabled = fresh;
    cwd.value = paths[mode];
    cwd.required = !fresh;
    $('#folder-label').innerHTML = fresh ? tr('工程空目录','Empty project folder') + optional : tr('工程根目录','Project folder');
    $('#folder-hint').textContent = fresh
      ? tr('留空时，请将提示词交给已在空目录中打开的 Agent。', 'Leave blank to give the prompt to an agent already working in an empty folder.')
      : tr('选择包含工程文件的文件夹。不会上传、移动或修改其中的文件。', 'Select the folder containing the project files. Nothing will be uploaded, moved or changed.');
    $('#project-note').innerHTML = icon(fresh ? 'ListChecks' : 'FolderCheck', 19) + '<span>' + (fresh
      ? tr('看板会生成一条初始化需求。复制提示词或分派给 Agent，让它搭建工程、制作首个可玩场景并编写制作标准。',
        'Create a setup ticket for a playable prototype and team standards. Copy the prompt or dispatch an agent when ready.')
      : tr('直接关联工程目录，沿用现有文件和 docs/standards 中的制作标准。不会生成初始化需求。',
        'Link your project and reuse any standards in docs/standards. No setup ticket will be created.')) + '</span>';
    form.querySelector('[type=submit]').innerHTML = fresh
      ? tr('创建并生成需求', 'Create setup ticket') + help('project-new')
      : tr('接入项目', 'Link project') + help('project-existing');
    (fresh ? form.elements.namedItem('name') : cwd).focus();
  };
  for (const button of form.querySelectorAll('[data-mode]')) button.onclick = () => setMode(button.dataset.mode);
  picker.onclick = async () => {
    const mode = form.dataset.mode;
    picker.disabled = true;
    panel.querySelector('.error')?.remove();
    try {
      const result = await centerRequest('/project-folder', { lang });
      if (form.isConnected && form.dataset.mode === mode && result.cwd) {
        cwd.value = result.cwd;
        cwd.focus();
      }
    } catch (error) {
      if (form.isConnected && form.dataset.mode === mode) report(error);
    } finally { picker.disabled = false; }
  };
  $('#blank-project').onclick = () => {
    const name = form.elements.namedItem('name');
    if (!name.reportValidity()) return;
    form.dataset.blank = 'true';
    form.noValidate = true;
    try { form.requestSubmit(); }
    finally {
      delete form.dataset.blank;
      form.noValidate = false;
    }
  };
  setMode('new');
}

export async function submitProject(form, selectProject) {
  if (form.dataset.busy) return;
  const mode = form.dataset.mode;
  const blank = !!form.dataset.blank;
  const values = Object.fromEntries(new FormData(form));
  const name = (mode === 'new' ? values.name : values.alias).trim();
  if (mode === 'new' && !name) throw new Error(tr('请填写项目名称', 'Enter a project name.'));
  form.dataset.busy = 'true';
  try {
    const data = mode === 'new' ? { name, engine: values.engine, genre: values.genre, idea: values.idea } : { name };
    const created = blank ? await api('projects', { name }) : await centerRequest('/project-setup',
      { mode, ...data, cwd: values.cwd.trim(), creator: state.user, lang });
    if (!form.isConnected || !panel.open) return;
    if (!$('#center').hidden) openCenter(false);
    await selectProject(created.id);
    if (!form.isConnected || !panel.open) return;
    if (!created.ticket) {
      panel.close();
      toast(blank ? tr('已创建项目', 'Board created') : tr('已关联工程目录', 'Project folder linked'));
      return;
    }
    const ticket = state.tickets.find(t => t.id === created.ticket);
    if (!ticket) {
      panel.close();
      toast(tr('已创建初始化需求，请刷新看板查看。', 'Setup ticket created. Refresh the board to view it.'));
      return;
    }
    setupReady(created, ticket);
  } finally { delete form.dataset.busy; }
}

function setupReady(project, ticket) {
  const prompt = taskPrompt({ project: project.id, name: project.name, category: ticket.category, ticket: ticket.id,
    port: location.port || '80', guide: state.guide || agentGuide, setup: ticket, cwd: project.cwd, lang });
  show(tr('初始化需求已创建', 'Setup ticket created'), `
    <div class="content">
      <div class="setup-ticket">${icon('CircleCheck', 20)}<strong>${esc(project.name)}</strong><span class="num">${ticketNo(ticket.id)}</span></div>
      <p>${project.cwd ? tr('复制提示词交给 Agent，或打开需求选择「分派任务」。Agent 接单后才会创建工程文件。', 'Copy the prompt to your agent, or open the ticket to dispatch one. The agent creates the files after claiming the task.')
        : tr('在你指定的空目录中打开 Agent，粘贴以下提示词。如需通过看板分派，请先在执行设置中绑定空目录。', 'Open an agent in your chosen empty folder and paste this prompt. To dispatch from the board, link the empty folder in Settings first.')}</p>
      <label>${tr('初始化提示词', 'Setup prompt')}
        <textarea rows="9" readonly id="setup-prompt" spellcheck="false">${esc(prompt)}</textarea></label>
      <div class="actions">
        <button class="control" data-do="detail" data-id="${ticket.id}">${tr('查看初始化需求', 'Open ticket')}</button>
        <button class="primary" id="copy-setup">${icon('Copy')}${tr('复制初始化提示词', 'Copy setup prompt')}${help('project-copy')}</button>
      </div>
    </div>`, 'project-dialog');
  $('#copy-setup').onclick = () => copy(prompt).catch(report);
}
