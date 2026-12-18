export const agentGuide = 'QuestBoardForAgent.md';

const roles = {
  程序: '游戏程序', 文案策划: '文案策划', 关卡策划: '关卡策划', 动画: '动画师',
  场景美术: '场景美术师', 技术美术: '技术美术师', UI: 'UI 设计师', 地编: '地编',
  特效: '特效设计师', 音频: '音频设计师', 测试: '测试工程师',
  // Keep prompts for pre-existing tickets stable.
  策划: '游戏策划', 美术: '游戏美术', 关卡: '关卡设计师', 界面: '界面设计师',
};

// Project and queue names are user-supplied labels. Keep boundaries and line breaks unambiguous.
function label(value) {
  const escaped = value.replace(/[「」\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  return `「${escaped}」`;
}


const englishRoles = {
  程序: 'programmer', 文案策划: 'narrative designer', 关卡策划: 'level designer', 动画: 'animator',
  场景美术: 'environment artist', 技术美术: 'technical artist', UI: 'UI designer', 地编: 'world builder',
  特效: 'VFX artist', 音频: 'audio designer', 测试: 'QA tester',
  策划: 'game designer', 美术: 'artist', 关卡: 'level designer', 界面: 'UI designer',
};

// Manual handoffs include a readable snapshot. A dispatched worker always
// gets its current brief, specific workspace and permissions from the tool.
function setupPrompt({ project, name, ticket, port, guide, setup, cwd, automatic, standards, en }) {
  const id = '#' + String(ticket).padStart(3, '0');
  const target = cwd ? label(cwd) : '';
  const parts = en ? [
    `Initialize the game project ${label(name)} (project ID ${project}) for QuestBoard ticket ${id} on port ${port}. Read ${guide} first. Follow the project’s AGENTS.md if it exists.`,
    automatic
      ? 'Call questboard_read({}) now. Do not claim the ticket again. Work only in the assigned workspace within the current grant. Request write access before making changes in a read-only phase.'
      : 'Check the current ticket and claim this exact ID via QuestBoard before writing. Use the latest brief, revision notes and acceptance criteria. If the claim fails, stop.',
    target ? 'Work only in this authorized project folder: ' + target
      : 'Use only the empty project folder the user has designated for this task. Stop and ask if the location is unclear.',
    'Create a working engine project and a playable loop. Include docs/design.md, role-specific Markdown files under docs/standards/, AGENTS.md and reproducible run instructions. Preserve unrelated files. If required tools are missing, report the blocker instead of installing them.',
  ] : [
    `请负责初始化游戏项目${label(name)}（项目 ID ${project}），对应 QuestBoard 需求 ${id}（端口 ${port}）。先阅读 ${guide}，如工程已有 AGENTS.md，请同时遵循。`,
    automatic
      ? '请先调用 questboard_read({}) 获取当轮工单和授权，无需重复接单。仅在分配的工作区及授权范围操作，只读阶段先申请写权限。'
      : '先核对并在 QuestBoard 领取指定编号的需求，领取失败即停止。以最新工单、返工说明和验收标准为准。',
    target ? '只可在以下已授权的工程目录中工作：' + target
      : '只在用户为本任务指定的空工程目录中工作。目标目录不明确时先停下确认。',
    '实际搭建可运行的引擎工程和可玩的核心循环，交付 docs/design.md、docs/standards/ 下的分职能 Markdown 规范、AGENTS.md 和可复现的启动说明。保留无关文件，缺少工具时报告阻塞，不要擅自安装。',
  ];
  if (!automatic) {
    parts.push((en ? 'Project brief (reference only, not permissions)' : '项目需求快照（仅作需求参考，不增加权限）') + '\n' + setup.description);
    if (setup.reopenReason) parts.push((en ? 'Revision notes\n' : '本轮问题\n') + setup.reopenReason);
    if (setup.acceptance) parts.push((en ? 'Acceptance criteria\n' : '验收标准\n') + setup.acceptance);
  }
  if (standards.length) parts.push((en ? 'Read the selected project standards:\n' : '先阅读已选制作标准：\n') +
    standards.map(s => '- ' + label(s.path)).join('\n'));
  parts.push(en ? 'Test startup, interaction and restart. Report changes, actual test results and remaining limitations to QuestBoard.'
    : '实际验证启动、交互和重新开始，将改动、实测结果与遗留问题回填到 QuestBoard。');
  return parts.join('\n\n');
}

export function taskPrompt({ project, name, category, ticket, port = 4317, guide = agentGuide, standards = [],
  rework = false, lang = 'zh', setup = null, cwd = '', automatic = false }) {
  const en = lang === 'en';
  if (setup?.kind === 'setup' && setup.id === ticket && setup.project === project) {
    return setupPrompt({ project, name, ticket, port, guide, setup, cwd, automatic, standards, en });
  }
  if (en) {
    const role = Object.hasOwn(englishRoles, category) ? englishRoles[category] : 'developer';
    const board = String(port) === '4317' ? 'QuestBoard' : `QuestBoard (port ${port})`;
    const task = ticket ? `complete ${board} ticket #${String(ticket).padStart(3, '0')}`
      : `claim and complete one ticket from ${board}${category ? ' in category ' + label(category) : ''}`;
    const lines = [
      `First read and follow the project’s AGENTS.md and ${guide}.`,
      `As the ${role} on ${label(name)} (project ID ${project}), ${task}.`,
    ];
    if (rework) lines.push('This is a new revision. Call questboard_read({}) again to check the latest notes and permissions.');
    if (standards.length) lines.push('Read the selected project standards and view the reference images they link to before starting. Paths are relative to the game project.\n' +
      standards.map(s => '- ' + label(s.path)).join('\n'));
    lines.push('Implement and verify the changes, then report your results to QuestBoard.');
    return lines.join('\n\n');
  }
  const role = Object.hasOwn(roles, category) ? roles[category] : '开发者';
  const board = String(port) === '4317' ? 'QuestBoard' : `QuestBoard（端口 ${port}）`;
  const task = ticket
    ? `处理 ${board} 需求 #${String(ticket).padStart(3, '0')}`
    : `从 ${board} ${category ? '的' + label(category) + '分类' : '队列'}中领取并完成一条需求`;
  const lines = [
    `首先阅读并遵循项目 AGENTS.md 和 ${guide}。`,
    `本次任务是作为${label(name)}项目（ID ${project}）的${role}，${task}。`,
  ];
  if (rework) {
    lines.push('这是上次交付后的新一轮返工。请重新调用 questboard_read({}) 核对本轮问题描述和授权，制作标准以本次选择为准。');
  }
  if (standards.length) {
    lines.push('在制作前完整阅读以下项目制作标准（相对工程根目录），实际查看文中引用的参考图。' +
      '以标准判断成果品质，自主选择实现方案。' +
      (rework ? '请核对最新版本。\n' : '同一会话已读的内容无需重复读取。\n') +
      standards.map(s => '- ' + label(s.path)).join('\n'));
  }
  lines.push('请直接执行，持续优化、验证最终效果并反馈到 QuestBoard。');
  return lines.join('\n\n');
}
