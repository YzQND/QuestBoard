import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { brief } from '../dispatch/brief.mjs';
import { taskPrompt } from '../public/prompt.js';

const project = { project: 2, name: '浮岛纪行' };

test('isolated scene art tasks keep the original prompt even after refresh or during repair', () => {
  const store = { projects: () => [{ id: 2, name: '浮岛纪行' }], get: () => ({ category: '场景美术' }) };
  const job = { project: 2, ticket: 28, standards: [{ path: 'docs/standards/场景美术制作标准.md' }] };
  const guide = fileURLToPath(new URL('../QuestBoardForAgent.md', import.meta.url));
  const expected = [
    '首先阅读并遵循项目 AGENTS.md 和 ' + guide + '。',
    '本次任务是作为「浮岛纪行」项目（ID 2）的场景美术师，处理 QuestBoard 需求 #028。',
    '在制作前完整阅读以下项目制作标准（相对工程根目录），实际查看文中引用的参考图。以标准判断成果品质，自主选择实现方案。同一会话已读的内容无需重复读取。\n- 「docs/standards/场景美术制作标准.md」',
    '请直接执行，持续优化、验证最终效果并反馈到 QuestBoard。',
  ].join('\n\n');
  for (const data of [{}, { refreshedFrom: 'old-base' }, { repair: { sources: [{ ticket: 27 }] } }]) {
    const workspace = { isolated: true, path: 'private directory', ...data };
    const { prompt, tools } = brief(store, job, '', () => {}, { workspace });
    assert.equal(prompt, expected);
    assert.equal(tools.some(t => t.name === 'questboard_source'), !!data.repair);
  }
});

test('task prompts contain only the two guides, role, project and task reference, and delivery goal', () => {
  const input = { ...project, category: '程序', ticket: 13, title: 'private title', description: 'private task' };
  const expected = [
    '首先阅读并遵循项目 AGENTS.md 和 QuestBoardForAgent.md。',
    '本次任务是作为「浮岛纪行」项目（ID 2）的游戏程序，处理 QuestBoard 需求 #013。',
    '请直接执行，持续优化、验证最终效果并反馈到 QuestBoard。',
  ].join('\n\n');
  assert.equal(taskPrompt(input), expected);
  assert.equal(taskPrompt({ ...input, port: '4317' }), expected);
  assert.match(taskPrompt({ ...input, ticket: 1234, category: '策划' }), /游戏策划，处理 QuestBoard 需求 #1234。/);
});

test('queue and custom-category prompts keep labels on one line without changing the role', () => {
  assert.match(taskPrompt(project), /开发者，从 QuestBoard 队列中领取并完成一条需求/);
  const text = taskPrompt({ project: 7, name: 'A」\nB', category: 'QA\r\nX\u2028Y', port: 5010 });
  assert.equal(text.split(/\r|\n|\u2028|\u2029/).length, 5);
  assert.match(text, /开发者，从 QuestBoard（端口 5010） 的「QA/);
  assert.match(taskPrompt({ ...project, category: 'constructor', ticket: 1 }), /开发者，处理/);
});

test('role prompts keep custom categories and only include explicitly selected project files', () => {
  const standards = [{ path: '资料/场景美术制作标准.md', version: 'private-version' }, { path: '资料/地编.md' }];
  for (const [category, role] of Object.entries({
    文案策划: '文案策划', 关卡策划: '关卡策划', 场景美术: '场景美术师', 技术美术: '技术美术师',
    UI: 'UI 设计师', 地编: '地编', 音乐制作: '开发者',
  })) {
    const plain = taskPrompt({ ...project, category });
    assert.equal(taskPrompt({ ...project, category, standards: [] }), plain);
    assert.ok(plain.includes('的' + role + '，'));
    assert.doesNotMatch(plain, /制作标准/);
    const text = taskPrompt({ ...project, category, standards });
    assert.ok(text.includes('的「' + category + '」分类'));
    assert.match(text, /查看.*参考图/);
    for (const item of standards) assert.ok(text.includes(item.path));
    assert.doesNotMatch(text, /private-version/);
  }
});

test('setup prompts target a specific project, use current content and respect dynamic grants', () => {
  const setup = { kind: 'setup', id: 5, project: 4, lang: 'en', category: '程序',
    description: 'Engine: Godot 4\nGenre: Puzzle', acceptance: 'Solve a room', reopenReason: 'Tune the reset delay' };
  const options = { project: 4, name: 'Lantern', ticket: 5, setup, lang: 'en', cwd: 'Approved folder', port: 5799 };
  const manual = taskPrompt(options);
  for (const phrase of ['Lantern', 'Godot 4', 'Puzzle', 'Approved folder', 'Solve a room', 'Tune the reset delay',
    'docs/design.md', 'docs/standards/', '#005', '5799', 'claim this exact ID']) assert.ok(manual.includes(phrase));
  assert.match(taskPrompt({ ...options, lang: 'zh', cwd: '' }), /用户为本任务指定的空工程目录/);
  assert.doesNotMatch(taskPrompt({ ...options, ticket: 6 }), /Godot 4/);
  const store = { projects: () => [{ id: 4, name: 'Lantern' }], get: () => setup };
  const { prompt } = brief(store, { project: 4, ticket: 5, cwd: 'Outside checkout' }, '', () => {},
    { workspace: { path: 'Isolated checkout' } });
  assert.match(prompt, /questboard_read/);
  assert.match(prompt, /Isolated checkout/);
  assert.doesNotMatch(prompt, /Outside checkout|Godot 4|Solve a room/);
});

test('English prompts preserve the project, category and standards without copying ticket text', () => {
  const prompt = taskPrompt({ project: 5, name: 'Sunlight', category: '场景美术', lang: 'en',
    standards: [{ path: 'docs/standards/Environment Art.md', version: 'unpublished' }], title: 'hidden details' });
  assert.match(prompt, /environment artist/);
  assert.match(prompt, /Environment Art\.md/);
  assert.match(prompt, /场景美术/);
  assert.doesNotMatch(prompt, /hidden details|unpublished/);
});
