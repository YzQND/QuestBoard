import { tr } from './i18n.js';

const descriptions = {
  chat: tr('和 Agent 讨论方案，整理成需求后发布', 'Discuss ideas with an agent and turn them into tickets.'),
  center: tr('给 Agent 派任务，查看各个需求的进度和状态', 'Assign tickets to agents and track each ticket’s progress and status.'),
  guide: tr('获取手动输入给外部 Agent 的接单指令', 'Get instructions to paste into an external agent’s chat so it can claim a ticket.'),
  'new-project': tr('创建新看板或关联已有工程', 'Start a board or link an existing project.'),
  'project-new': tr('通过发布初始化需求，新建一个项目和对应的看板', 'Create a project and its board by posting a setup ticket.'),
  'project-existing': tr('只新建一个看板，关联已有的本机工程', 'Create a board linked to an existing project on this computer.'),
  'project-blank': tr('只新建空白看板，以后再关联游戏工程', 'Create a blank board now and link a game project later.'),
  'project-copy': tr('复制工程搭建说明，手动交给 Agent 执行', 'Copy the project setup instructions, then paste them into an agent’s chat.'),

  'ac-work': tr('查看各需求的更新内容/把自己的改动提交到新版本', 'Review changes by ticket or save your own changes as a new version.'),
  'ac-queue': tr('返回任务列表，查看进度和执行日志', 'Return to the queue to see job progress and logs.'),
  'ac-settings': tr('选择工程和默认模型，设置可同时执行的需求数量', 'Choose the project, default model and how many tickets can run at once.'),
  'ac-start': tr('各项目开始按照优先级自动派单', 'Start dispatching tickets by priority across all projects.'),
  'ac-pause': tr('各项目暂停派单和自动更新工程，进行中的工作继续', 'Pause dispatch and auto-updates for all projects. Running jobs continue.'),
  'ac-dispatch': tr('选择模型和权限，确认后任务进入排队队列', 'Choose a model and permissions, then confirm to queue the job.'),
  'ac-handoff': tr('所有项目暂停派单，把这条需求退回为待接单', 'Pause dispatch across all projects and make this ticket available to claim again.'),
  'ac-sync-resume': tr('把main工程的新改动更新到需求独立工作区，再继续工作', 'Sync this ticket’s workspace with the main project, then resume work.'),
  'ac-resolve-sync': tr('让原来的 Agent 处理和另外一个需求相冲突的改动', 'Ask the original agent to resolve conflicts with another ticket’s changes.'),

  'wb-deliveries': tr('查看各需求是否已写入main工程，是否需要人工处理', 'See which changes are in the main project and which tickets need your attention.'),
  'wb-history': tr('按需求回看每轮改动，可进行撤销', 'Review and undo changes by ticket and round.'),
  'wb-changes': tr('本地人工修改内容的浏览和提交', 'Review and commit changes you made locally.'),
  'wb-tree': tr('在看板里浏览工程文件，可直接编辑脚本和文档', 'Browse project files and edit scripts and documents directly on the board.'),
  'wb-view': tr('查看这条需求的改动是否已写入main工程', 'See if this ticket’s changes are in the main project.'),
  'wb-retire': tr('删除任务副本以腾出空间，保留版本记录', 'Free up space by deleting the working copy. Version history is kept.'),
  'wb-confirm-scope': tr('核对这次修复涉及的文件', 'Check which files this fix affects.'),
  'wb-load': tr('单独准备一份工程，载入改动准备进行独立测试', 'Load the changes into a separate copy of the project for testing.'),
  'wb-check': tr('按项目预设的步骤自动测试这版改动', 'Run the project’s automated tests on this version.'),
  'wb-pass': tr('记录测试通过，改动将写入正式工程', 'Record a passing test. The changes will go into the main project.'),
  'wb-create-repair': tr('把测试发现的问题建成新需求，等你分派', 'Turn the test issue into a new ticket for you to assign.'),
  'wb-regression': tr('把修复后仍存在的问题交给制作人处理', 'Send the remaining issue to the producer for review.'),
  'wb-retry': tr('基于最新工程生成测试版，重新测试', 'Prepare a new test version from the latest project and retest.'),
  'wb-withdraw': tr('保留本轮成果，原需求退回待接单', 'Keep this round’s work and reopen the original ticket for others to claim.'),
  'wb-withdraw-history': tr('放弃这次撤销或恢复，正式工程保持不变', 'Cancel this undo or redo and leave the main project unchanged.'),
  'wb-pin': tr('不再自动删除这份副本，编译缓存仍按设置清理', 'Keep this workspace. Build caches still follow your cleanup settings.'),
  'wb-unpin': tr('恢复按期清理，已到期的副本可能立即被删除', 'Resume scheduled cleanup. An expired workspace may be deleted immediately.'),
  'wb-recycle-retry': tr('再次检查，符合清理条件的副本可能立即被删除', 'Check again. An eligible workspace may be deleted immediately.'),
  'wb-history-ticket': tr('逐轮查看这条需求改了哪些文件、改了什么', 'Review the files and changes from each round of this ticket.'),

  'chat-context': tr('预览自动引用的资料，设置常驻文件', 'Preview automatic references and pin project files.'),
  'chat-pure': tr('新开对话，不自动添加任何上下文', 'Start a new chat without automatically adding any context.'),
  progress: tr('记录进展，接单期限从现在起重算一小时', 'Log progress and reset the claim to one hour from now.'),
  claim: tr('以你的名义人工领取这条需求', 'Manually claim this ticket in your name.'),
  delegate: tr('复制这条需求的接单指令，手动发给外部 Agent', 'Copy this ticket’s claim instructions to paste into an external agent’s chat.'),
  instructions: tr('复制指令，手动输入到外部Agent，让其从队列中接一条需求', 'Copy and paste these instructions into an external agent’s chat so it can claim a ticket.'),
  origin: tr('回到发布这条需求的原始对话', 'Return to the conversation where this ticket was posted.'),
};

export function help(key) {
  return descriptions[key] ? `<i data-help="${key}" aria-hidden="true" title=""></i>` : '';
}

const tip = document.createElement('div');
tip.id = 'button-tip';
tip.setAttribute('role', 'tooltip');
let owner;

function hide() {
  if (!owner) return;
  owner.removeAttribute('aria-describedby');
  owner = null;
  tip.remove();
}

function show(mark) {
  hide();
  const rect = mark.getBoundingClientRect();
  if (!rect.width) return;
  owner = mark.closest('button');
  tip.textContent = descriptions[mark.dataset.help];
  // Keep the tooltip in the modal's layer, outside any scrolling button group.
  (owner.closest('dialog') || document.body).append(tip);
  owner.setAttribute('aria-describedby', tip.id);
  const button = owner.getBoundingClientRect();
  const center = rect.left + rect.width / 2;
  const { width, height } = tip.getBoundingClientRect();
  const left = Math.max(10, Math.min(center - width / 2, document.documentElement.clientWidth - width - 10));
  const below = button.top < height + 16 ||
    (owner.dataset.chat === 'starter' && button.bottom + height + 16 < window.innerHeight);
  tip.classList.toggle('below', below);
  tip.style.left = left + 'px';
  tip.style.top = (below ? button.bottom + 8 : button.top - height - 8) + 'px';
  tip.style.setProperty('--arrow', (center - left) + 'px');
}

document.addEventListener('pointerover', e => {
  if (e.target.hasAttribute('data-help')) show(e.target);
});
document.addEventListener('pointerout', e => {
  if (e.target.hasAttribute('data-help')) hide();
});
document.addEventListener('focusin', e => {
  if (e.target.matches('button:focus-visible')) {
    const mark = e.target.querySelector('[data-help]');
    if (mark) show(mark);
  }
});
document.addEventListener('focusout', hide);
document.addEventListener('click', e => {
  hide();
  if (e.target.hasAttribute('data-help')) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);
document.addEventListener('keydown', hide);
document.addEventListener('scroll', hide, true);
window.addEventListener('resize', hide);
