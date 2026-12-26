import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { Store } from '../src/store.mjs';
import { acpAdapter } from '../runners/acp.mjs';
import { claude } from '../runners/claude.mjs';
import { register } from '../runners/index.mjs';
import { createServer } from '../src/http.mjs';
import { Center } from './center.mjs';

let clockOffset = 0;
const store = new Store(':memory:', () => Date.now() + clockOffset);
const project = store.createProject({ name: '浮岛纪行（隔离演示）' }).id;
const categories = ['场景美术', '地编', '测试'];
const tickets = ['调整风车浮岛的镜头与构图', '优化主角落地时的镜头缓动', '整理场景验收清单']
  .map((title, i) => store.create({ project, title, category: categories[i], description: '隔离测试', priority: 'P' + i }));
const instructions = [];
const prompts = new Map();
const turns = new Map();
const driver = {
  name: '模拟 Agent', resume: true, phases: true,
  async catalog() {
    const steady = { id: 'steady', name: '均衡' };
    return {
      defaultModel: 'breeze', defaultEffort: 'quick',
      models: [
        { id: 'breeze', name: 'Breeze', defaultEffort: 'quick', efforts: [{ id: 'quick', name: '快速' }, steady] },
        { id: 'cumulus', name: 'Cumulus', defaultEffort: 'steady', efforts: [steady, { id: 'deep', name: '深入' }] },
      ],
    };
  },
  async create({ tools }) {
    const { resolve, promise } = Promise.withResolvers();
    function session({ id = 'demo-' + (turns.size + 1), readOnly }) {
      return {
        id,
        async run(prompt, emit) {
          await tools.find(t => t.name === 'questboard_read').call({});
          prompts.set(id, prompt);
          emit('start', readOnly ? '正在只读分析任务范围。' : '正在模拟执行，未启动游戏引擎。');
          turns.set(id, answer => resolve({ status: 'completed', answer: JSON.stringify(answer) }));
          return promise;
        },
        async steer(text) { instructions.push(text); },
        async interrupt() { resolve({ status: 'interrupted' }); },
      };
    }
    return { open: session, resume: session, async close() {} };
  },
};
const cwd = mkdtempSync(join(tmpdir(), 'QuestBoard-Demo-'));
// Exercise real provider capabilities without resolving a CLI or starting a paid session.
const registry = new Map([['demo', driver], ['basic', { name: '无模型列表' }]]);
const offline = () => assert.fail('UI checks must never start a provider process');
register(registry, 'claude', {
  ...claude, create: offline,
  catalog: () => ({ models: [{ id: 'sonnet', efforts: [{ id: 'high' }] }] }),
});
register(registry, 'studio-acp', {
  ...acpAdapter({ name: 'Studio ACP', command: process.execPath }), create: offline,
});
const center = new Center(store, registry);
center.start();
const server = createServer(store, center);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser;
try {
  mkdirSync('test-results', { recursive: true });
  const standards = join(cwd, 'docs', 'standards');
  mkdirSync(standards, { recursive: true });
  for (const file of ['场景美术制作标准.md', '地编.md', '自定义职能.md']) {
    writeFileSync(join(standards, file), '# 隔离演示标准');
  }
  browser = await chromium.launch({ channel: process.env.QB_BROWSER || 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1366, height: 920 } });
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const dispatches = [];
  const limits = [];
  page.on('request', req => {
    if (req.url().endsWith('/api/center/dispatch')) dispatches.push(req.postDataJSON());
    if (req.url().endsWith('/api/center/limits')) limits.push(req.postDataJSON());
  });
  const click = action => page.locator(`[data-do="${action}"]:visible`).first().click();
  const send = () => page.locator('#panel button.primary').click();
  const shot = async name => page.screenshot({
    path: `test-results/${name}.png`, fullPage: !await page.isVisible('#panel'),
  });
  const select = id => page.locator(`.ac-job[data-id="${id}"]`).click();
  const status = () => center.snapshot(project);
  const platform = page.locator('#panel select[name=provider]');
  const engine = page.locator('#panel select[name=engine]');
  const model = page.locator('#panel select[name=model]');
  const effort = page.locator('#panel select[name=effort]');
  const session = page.locator('#panel select[name=resumeFrom]');
  const choice = field => field.locator('option:checked').textContent();
  const checkWidth = async () => assert.ok(await page.locator('#panel').evaluate(el => el.scrollWidth <= el.clientWidth));
  const base = 'http://127.0.0.1:' + server.address().port;
  const snapshot = url => url.pathname === '/api/center' && url.searchParams.get('project') === String(project);
  const checkStale = async (path, body) => {
    const endpoint = base + '/api/center/' + path;
    await page.route(endpoint, route => route.fulfill({ status: 409, json: { error: '模拟任务已更新' } }), { times: 1 });
    const posted = page.waitForRequest(endpoint);
    await send();
    assert.deepEqual((await posted).postDataJSON(), body);
    await page.locator('#panel .error').filter({ hasText: '模拟任务已更新' }).waitFor();
    await page.click('#panel .modalhead [data-do=close]');
  };
  const main = name => page.locator(`#standard-main[value="${name}"]`);
  const more = page.locator('.standards details > summary');
  const other = name => page.locator(`.standards details input[value="${name}"]`);
  // Exercise copy commands without reading or replacing the user's clipboard.
  await page.addInitScript(() => {
    let value = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text) { value = text; },
      async readText() { return value; },
    } });
  });
  await page.goto(base);
  await click('detail');
  // An older request for the empty directory must never overwrite a newer selection.
  const catalog = '**/api/center/catalog';
  let stale;
  await page.route(catalog, route => { stale = route; }, { times: 1 });
  const first = page.waitForRequest(catalog);
  await page.click('#panel [data-do=ac-dispatch]');
  assert.equal((await first).postDataJSON().cwd, '');
  const slots = page.locator('form[data-kind=ac-limits]');
  const agents = slots.locator('[name=limit]');
  const ue = slots.locator('[name=ueLimit]');
  const save = async (limit, ueLimit, previous) => {
    await agents.fill(String(limit));
    await ue.fill(String(ueLimit));
    await slots.locator('button').click();
    await slots.getByText('已保存并发上限').waitFor();
    assert.deepEqual(limits.at(-1), { project, limit, ueLimit, previous });
    assert.equal(status().limit, limit);
    assert.equal(status().ueCapacity, ueLimit);
  };
  // The provider lookup is pending and the required project folder is blank.
  assert.equal(await agents.inputValue(), '3');
  assert.equal(await ue.inputValue(), '2');
  await slots.getByText(/人工验收不占用/).waitFor();
  await agents.fill('33');
  await ue.fill('0');
  assert.equal(await slots.locator('input:invalid').count(), 2);
  await slots.locator('button').click();
  assert.equal(limits.length, 0);
  await save(4, 3, { limit: 3, ueLimit: 2 });
  assert.equal(await page.inputValue('#panel [name=cwd]'), '');
  await page.fill('#panel [name=cwd]', cwd);
  await page.selectOption('#panel [name=mode]', 'hybrid');
  await page.waitForSelector('#panel [name=model]:enabled');
  const delayed = page.waitForResponse(catalog);
  await stale.fulfill({ json: { models: [], defaultModel: '', defaultEffort: '' } });
  await delayed;
  assert.equal(await choice(model), '平台默认 · Breeze');
  assert.equal(await choice(effort), '平台默认 · 快速');
  await page.selectOption('#panel [name=provider]', 'basic');
  await page.getByText('该平台仅提供默认设置。').waitFor();
  assert.ok(await model.isDisabled() && await effort.isDisabled());
  await page.route(catalog, route =>
    route.fulfill({ status: 503, json: { error: '模拟连接失败' } }), { times: 1 });
  await page.selectOption('#panel [name=provider]', 'demo');
  await page.getByText(/模拟连接失败/).waitFor();
  // Preserve the existing preference if the catalog is offline. Dispatch still needs a fresh catalog.
  assert.ok(await page.isEnabled('#panel button.primary'));
  await page.getByText('重新获取').click();
  await model.selectOption('cumulus');
  assert.equal(await choice(effort), '平台默认 · 均衡');
  await effort.selectOption('deep');
  assert.ok(await page.isChecked('#panel [name=network]'));
  assert.ok(await page.isChecked('#panel [name=gitCommit]'));
  assert.equal(await page.inputValue('#panel [name=standardsDir]'), 'docs/standards');
  await page.uncheck('#panel [name=network]');
  assert.equal(await engine.inputValue(), 'auto');
  await engine.selectOption('godot');
  await shot('center-settings');
  await send();
  await page.waitForSelector('#ac-automatic');
  assert.ok(await session.isHidden());
  assert.equal(status().settings.network, false);
  assert.equal(status().settings.engineProfile, 'godot');
  assert.equal(status().ueLimit, 1);
  assert.equal(status().ueCapacity, 3);
  await page.locator('#ac-automatic').filter({ hasText: '编辑器通道' }).waitFor();
  assert.equal(await platform.inputValue(), 'demo');
  await platform.selectOption('basic');
  await page.locator('#ac-full:visible').waitFor();
  await page.locator('#ac-scope:visible').waitFor();
  await page.getByText('该平台仅提供默认设置。').waitFor();
  assert.ok(await model.isDisabled() && await effort.isDisabled());
  await platform.selectOption('demo');
  await page.locator('#ac-automatic:visible').waitFor();
  assert.equal(status().settings.gitCommit, true);
  assert.equal(status().settings.model, 'cumulus');
  assert.equal(status().settings.effort, 'deep');
  await page.waitForSelector('#panel [name=model]:enabled');
  assert.equal(await choice(model), '项目默认 · Cumulus');
  assert.equal(await choice(effort), '项目默认 · 深入');
  assert.equal(await page.isVisible('#panel [name=paths]'), false);
  await page.selectOption('#panel [name=kind]', 'auto');
  await main('场景美术').waitFor();
  assert.equal(await main('场景美术').isChecked(), false);
  assert.equal(await other('地编').isVisible(), false);
  await main('场景美术').check();
  await shot('center-dispatch');
  await more.click();
  assert.equal(await other('场景美术').count(), 0);
  await other('地编').check();
  assert.equal(await other('自定义职能').isChecked(), false);
  await shot('center-standards');
  await more.click();
  await page.check('#ac-manual');
  await page.fill('#panel [name=paths]', 'Unused/Scope');
  await page.check('#panel [name=ue]');
  await page.uncheck('#ac-manual');
  await send();
  await page.waitForSelector('#ac-controls [data-do=ac-cancel]');
  assert.equal(status().active, 0);
  assert.equal(status().jobs[0].dynamic, true);
  assert.equal(dispatches[0].provider, 'demo');
  assert.equal(store.get(tickets[0].id).provider, 'demo');
  assert.deepEqual(status().jobs[0].paths, []);
  assert.equal(status().jobs[0].ue, false);
  assert.equal('model' in dispatches[0] || 'effort' in dispatches[0], false);
  assert.ok(!('resumeFrom' in dispatches[0]));
  assert.deepEqual(dispatches[0].resolved, { model: 'cumulus', effort: 'deep' });
  assert.equal(status().jobs[0].model, 'cumulus');
  assert.equal(status().jobs[0].effort, 'deep');
  assert.deepEqual(dispatches[0].standards.map(s => s.name).sort(), ['地编', '场景美术']);
  assert.deepEqual(status().jobs[0].standards, dispatches[0].standards);
  const record = page.locator('#ac-info .ac-standards');
  await record.filter({ hasText: '场景美术' }).filter({ hasText: '地编' }).waitFor();
  await page.locator('#ac-info').getByText(/cumulus · Deep/).waitFor();
  await page.locator('#ac-summary').getByText(/cumulus · Deep/).waitFor();
  await click('center');
  await page.waitForSelector('.card .ac-tag');
  await click('detail');
  await page.waitForSelector('#panel [data-do=ac-open]');
  assert.equal(await page.locator('#panel [data-do=delete]').count(), 0);
  await click('ac-open');
  await click('ac-start');
  await send();
  await page.locator('#ac-events').getByText('正在只读分析任务范围。').waitFor();
  await page.locator('#ac-info').getByText('工程只读').waitFor();
  const initialPrompt = prompts.get('demo-1');
  assert.ok(initialPrompt.includes('docs/standards/场景美术制作标准.md'));
  assert.ok(initialPrompt.includes('docs/standards/地编.md'));
  assert.ok(!initialPrompt.includes('自定义职能.md'));
  assert.equal(status().ueActive, 0);
  turns.get('demo-1')({
    status: 'resources', paths: ['Source/Camera'], exclusive: false, ue: true, reason: '调整镜头与 PIE 复测',
  });
  await page.locator('#ac-info').getByText('执行阶段 1').waitFor();
  assert.equal(prompts.get('demo-1'), initialPrompt);
  await click('ac-dispatch');
  await main('地编').check();
  await page.selectOption('#panel [name=ticket]', String(tickets[2].id));
  await page.locator('#standard-main[value="测试"]:disabled').waitFor();
  await page.selectOption('#panel [name=ticket]', String(tickets[1].id));
  await main('地编').waitFor();
  assert.equal(await main('地编').isChecked(), false);
  await page.selectOption('#panel [name=kind]', 'auto');
  await model.selectOption('breeze');
  assert.equal(await choice(effort), '平台默认 · 快速');
  assert.equal(await effort.locator('[value=deep]').count(), 0);
  await page.getByText(/已切换到平台默认深度/).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await more.click();
  await checkWidth();
  await more.click();
  await checkWidth();
  await shot('center-override-mobile');
  await page.setViewportSize({ width: 1366, height: 920 });
  await send();
  await page.waitForSelector('.ac-job[data-id="2"]');
  assert.equal(dispatches[1].model, 'breeze');
  assert.equal(dispatches[1].standards?.length ?? 0, 0);
  assert.equal(dispatches[1].effort, '');
  assert.deepEqual(dispatches[1].resolved, { model: 'breeze', effort: 'quick' });
  assert.equal(status().jobs.find(j => j.id === 2).effort, 'quick');
  await select(1);
  await select(2);
  await page.locator('#ac-info').getByText(/breeze · Quick/).waitFor();
  await page.locator('#ac-events').getByText('正在只读分析任务范围。').waitFor();
  assert.doesNotMatch(prompts.get('demo-2'), /制作标准/);
  turns.get('demo-2')({
    status: 'resources', paths: ['Source/Camera/Follow.cpp'], exclusive: false, ue: false,
    reason: '优化落地时的镜头跟随曲线。',
  });
  await page.locator('#ac-info').getByText('等待资源', { exact: true }).waitFor();
  // Shared checkouts continue to release the agent slot between phases.
  assert.deepEqual(status().agentSlots, []);
  await page.locator('.ac-slots').getByText('其他执行任务或手动接单 · 1').waitFor();
  assert.equal(status().active, 1);
  assert.equal(await page.isVisible('#ac-controls [data-do=ac-steer]'), false);
  const waiting = status().jobs.find(job => job.id === 2);
  await click('ac-withdraw');
  await page.locator('#panel').getByText(/原会话和已有资产锁会保留/).waitFor();
  await checkStale('jobs/2/stop', { project, updatedAt: waiting.updatedAt, controlRevision: waiting.controlRevision });
  await click('ac-dispatch');
  await page.waitForSelector('#panel [name=model]:enabled');
  assert.equal(await choice(effort), '项目默认 · 深入');
  await model.selectOption('');
  assert.equal(await choice(effort), '平台默认 · 快速');
  await model.selectOption({ label: '项目默认 · Cumulus' });
  assert.equal(await choice(effort), '项目默认 · 深入');
  await model.selectOption('breeze');
  await effort.selectOption('steady');
  await shot('center-override');
  await page.check('#ac-manual');
  await page.fill('#panel [name=paths]', 'Docs');
  await send();
  await page.waitForSelector('.ac-job[data-id="3"]');
  assert.equal(status().jobs.find(j => j.id === 3).dynamic, false);
  assert.equal(dispatches[2].model, 'breeze');
  assert.equal(dispatches[2].effort, 'steady');
  assert.deepEqual(dispatches[2].resolved, { model: 'breeze', effort: 'steady' });
  assert.equal(status().jobs.find(j => j.id === 3).effort, 'steady');
  assert.equal(status().settings.model, 'cumulus');
  assert.equal(status().settings.effort, 'deep');
  await select(1);
  await click('ac-steer');
  await page.fill('#panel textarea', '保留原有镜头碰撞，补充正常游玩视角对比。');
  await send();
  await page.locator('#ac-events').getByText(/保留原有镜头碰撞/).waitFor();
  assert.equal(instructions.length, 1);
  assert.equal(status().active, 2);
  assert.equal(status().ueActive, 1);
  // Project settings are locked, but the board-wide limit can be lowered
  // below current usage without interrupting either running job.
  await click('ac-settings');
  assert.ok(await page.isDisabled('#panel [name=cwd]'));
  assert.equal(await ue.inputValue(), '3');
  await page.setViewportSize({ width: 390, height: 844 });
  await checkWidth();
  await save(1, 1, { limit: 4, ueLimit: 3 });
  await page.locator('.ac-meter b.ac-over').filter({ hasText: '2 / 1' }).waitFor();
  assert.equal(status().active, 2);
  assert.equal(status().ueActive, 1);
  await save(32, 16, { limit: 1, ueLimit: 1 });
  await page.locator('.ac-meter .ac-dense').waitFor();
  assert.equal(status().ueLimit, 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await save(3, 2, { limit: 32, ueLimit: 16 });
  await page.click('#panel .modalhead [data-do=close]');
  await page.setViewportSize({ width: 1366, height: 920 });
  await page.locator('#toast').waitFor({ state: 'hidden' });
  await shot('center');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot('center-mobile');
  await page.setViewportSize({ width: 1366, height: 920 });
  await select(2);
  await page.locator('#ac-info').getByText(/等待 #1 释放/).waitFor();
  await shot('center-conflict');
  turns.get('demo-1')({ status: 'review', result: '模拟调整完成', verification: '模拟复测通过' });
  await page.locator('#ac-info').getByText('执行阶段 1').waitFor();
  assert.equal(store.get(tickets[0].id).status, 'review');
  assert.equal(status().ueActive, 0);
  assert.deepEqual(status().jobs.find(j => j.id === 2).paths, ['Source/Camera/Follow.cpp']);
  const checkSyncResume = async () => {
    // A shared job exposes only Resume. Simulate a held isolated checkout
    // entirely in the browser, including a newer snapshot during confirmation.
    const sync = page.locator('#ac-controls [data-do=ac-sync-resume]');
    await page.locator('#ac-controls [data-do=ac-resume]').waitFor();
    assert.equal(await sync.count(), 0);
    const info = status();
    const held = info.jobs.find(job => job.id === 2);
    const { updatedAt, controlRevision } = held;
    assert.equal(held.status, 'held');
    Object.assign(held, { isolated: true, canSync: true });
    info.settings.isolated = true;
    await page.route(snapshot, route => route.fulfill({ json: info }));
    await select(2);
    await sync.click();
    const dialog = page.locator('#panel [data-kind=ac-sync-resume]');
    await dialog.getByText(/自动备份.*三方合并/).waitFor();
    await dialog.getByText(/原会话.*模型额度/).waitFor();
    assert.equal(await dialog.locator('textarea:required').count(), 0);
    const text = '复核合并后的镜头参数，再执行验证。';
    await dialog.locator('textarea').fill(text);
    await page.setViewportSize({ width: 390, height: 844 });
    await checkWidth();
    await shot('center-sync-resume');
    held.updatedAt++;
    held.controlRevision++;
    held.title = '更新后的模拟需求';
    await page.locator('#ac-info').filter({ hasText: held.title }).waitFor();
    await checkStale('jobs/2/sync-resume', { project, updatedAt, controlRevision, text });
    assert.equal(await page.locator('[data-do=ac-resolve-sync]').count(), 0);
    const asset = 'Content/Characters/' + 'Hero'.repeat(22) + '.uasset';
    const path = 'Source/Camera/' + 'Follow'.repeat(18) + '.cpp';
    Object.assign(info, { physical: 1, buildTicket: 3, laneTicket: null, assetLocks: [{ ticket: 1, path: asset }] });
    Object.assign(held, { assetLocks: [asset], waitCycle: [2, 3, 2], repairOf: 1 });
    Object.assign(info.jobs.find(job => job.id === 3), { waitingFor: [2], dependsOn: [2] });
    await select(3);
    await page.locator('.ac-usage').filter({ hasText: '实际执行 1' }).filter({ hasText: 'Agent 编译 #003' }).waitFor();
    await page.click('.ac-usage .ac-locks summary');
    await page.locator('.ac-usage .ac-locks').filter({ hasText: '#001 ' + asset }).waitFor();
    await page.locator('#ac-info .ac-dependencies').filter({ hasText: '正在等待 #002' }).waitFor();
    await page.locator('.ac-dependencies [data-do=ac-select]').first().click();
    await page.locator('.ac-dependencies').filter({ hasText: '#002 → #003 → #002' }).filter({ hasText: '缩小' }).waitFor();
    await page.click('.ac-dependencies .ac-locks summary');
    await page.locator('.ac-dependencies').filter({ hasText: '仅可借用原需求已有的资产锁' }).waitFor();
    await page.locator('.ac-dependencies .ac-locks').getByText('#001 ' + asset).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await shot('center-wait-cycle-mobile');
    Object.assign(held, { waitCycle: [], canResolve: true, syncConflicts: [path] });
    await select(2);
    await click('ac-resolve-sync');
    await page.locator('#panel .ac-conflicts').getByText(path).waitFor();
    await page.locator('#panel').getByText(/原会话.*只允许写入/).waitFor();
    await page.fill('#panel textarea', text);
    await checkWidth();
    await shot('center-resolve-sync-mobile');
    await checkStale('jobs/2/resolve-sync', { project, updatedAt: held.updatedAt, controlRevision: held.controlRevision, text });
    await page.unroute(snapshot);
    await page.setViewportSize({ width: 1366, height: 920 });
    await select(2);
    await sync.waitFor({ state: 'detached' });
  };
  for (const action of ['ac-stop', 'ac-resume', 'ac-stop', 'ac-handoff']) {
    if (action === 'ac-resume') await checkSyncResume();
    await click(action);
    await send();
  }
  await page.waitForSelector('#ac-controls [data-do=detail]');
  assert.equal(store.get(tickets[1].id).status, 'open');
  assert.equal(status().paused, true);
  assert.equal(status().jobs.find(j => j.ticket === tickets[1].id).status, 'handed');
  await select(1);
  const badge = state => Promise.all(['.ac-job[data-id="1"]', '#ac-info'].map(selector =>
    page.locator(selector + ' .ac-tag').filter({ hasText: state }).waitFor()));
  await badge('待验收');
  store.action(tickets[0].id, 'accept', { actor: '制作人' });
  await badge('已完成');
  await page.locator('#ac-events article:last-child').getByText('验收通过', { exact: true }).waitFor();
  assert.equal(await page.locator('#ac-info .ac-alert').count(), 0);
  store.action(tickets[0].id, 'reopen', { actor: '制作人', text: '需要再次调整' });
  await badge('已重开');
  await page.goto(base + '/?project=' + project + '&ticket=' + tickets[0].id);
  await main('场景美术').check();
  await click('delegate');
  await page.locator('.copied').waitFor();
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(prompt.includes('docs/standards/场景美术制作标准.md'));
  assert.ok(!prompt.includes('地编.md'));
  await click('edit-reason');
  await page.fill('[name=reopenReason]', '仅修复当前镜头的遮挡');
  await send();
  await page.locator('.rework p').filter({ hasText: '仅修复当前镜头的遮挡' }).waitFor();
  await page.click('#panel [data-do=ac-dispatch]');
  await page.locator('#ac-brief').filter({ hasText: '仅修复当前镜头的遮挡' }).waitFor();
  assert.match(await page.textContent('#ac-brief'), /原需求描述 · 隔离测试/);
  await session.waitFor();
  assert.equal(await choice(session), '继续上次会话');
  assert.equal(await session.inputValue(), '1');
  await platform.selectOption('basic');
  assert.ok(await session.isDisabled());
  assert.equal(await session.inputValue(), '');
  await platform.selectOption('demo');
  assert.equal(await session.inputValue(), '1');
  await session.selectOption({ label: '新建会话' });
  await page.selectOption('#panel [name=ticket]', String(tickets[1].id));
  assert.ok(await session.isHidden() && await session.isDisabled());
  await page.selectOption('#panel [name=ticket]', String(tickets[0].id));
  assert.equal(await choice(session), '继续上次会话');
  await page.waitForSelector('#panel [name=model]:enabled');
  await model.selectOption('breeze');
  await effort.selectOption('steady');
  await main('场景美术').waitFor();
  assert.equal(await main('场景美术').isChecked(), false);
  await shot('center-rework');
  await page.setViewportSize({ width: 390, height: 844 });
  await checkWidth();
  await shot('center-rework-mobile');
  await page.setViewportSize({ width: 1366, height: 920 });
  await send();
  await page.locator('#ac-info .ac-tag').filter({ hasText: '继续上次会话' }).waitFor();
  assert.equal(dispatches[3].resumeFrom, 1);
  assert.equal(dispatches[3].model, 'breeze');
  assert.equal(dispatches[3].effort, 'steady');
  assert.equal(dispatches[3].standards, undefined);
  assert.equal(status().jobs[0].resumeFrom, 1);
  await click('ac-cancel');
  await send();
  await page.locator('#ac-info .ac-tag').filter({ hasText: '已取消' }).waitFor();
  await click('ac-dispatch');
  await session.selectOption({ label: '新建会话' });
  await send();
  await page.waitForSelector('.ac-job[data-id="5"]');
  assert.ok(!('resumeFrom' in dispatches[4]));
  assert.equal(status().jobs[0].resumeFrom, null);
  assert.equal(status().jobs[0].model, 'cumulus');
  assert.equal(status().jobs[0].effort, 'deep');
  await click('center');
  await click('guide');
  await page.selectOption('#scope', '地编');
  await main('地编').check();
  await click('instructions');
  await page.locator('.copied').waitFor();
  const queuePrompt = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(queuePrompt.includes('docs/standards/地编.md'));
  assert.ok(!queuePrompt.includes('场景美术制作标准.md'));
  // Keep scheduling paused. Check the ticket editor and the dispatch dialog against the same registry.
  assert.ok(status().paused);
  const notice = page.locator('#panel .ac-provider-notice');
  for (const [provider, name] of [['claude', 'Claude Code'], ['studio-acp', 'Studio ACP']]) {
    await page.goto(base + '/?project=' + project);
    await click('new');
    await page.fill('#panel [name=title]', name + ' 平台回归');
    await page.fill('#panel [name=description]', '隔离测试，不启动真实客户端');
    await platform.selectOption({ label: name });
    assert.equal(await platform.inputValue(), provider);
    await send();
    const dispatch = page.locator('#panel [data-do=ac-dispatch]');
    const ticket = Number(await dispatch.getAttribute('data-id'));
    assert.equal(store.get(ticket).provider, provider);
    await dispatch.click();
    await page.locator('#ac-brief').filter({ hasText: '隔离测试，不启动真实客户端' }).waitFor();
    assert.equal(await platform.inputValue(), provider);
    await notice.filter({ hasText: '平台原生工具' }).waitFor();
    assert.equal(await page.locator('#panel .ac-network').textContent(), status().settings.network ? '允许联网' : '限制联网');
    await platform.selectOption('demo');
    await page.waitForSelector('#panel [name=model]:enabled');
    assert.equal(await choice(model), '项目默认 · Cumulus');
    assert.equal(await choice(effort), '项目默认 · 深入');
    assert.ok(await notice.isHidden());
    assert.ok(await page.isVisible('#ac-automatic') && await page.isHidden('#ac-scope'));
    await platform.selectOption(provider);
    await notice.filter({ hasText: '平台原生工具' }).waitFor();
    await page.locator('#panel .ac-approval b').filter({ hasText: name }).waitFor();
    const phased = provider === 'claude';
    assert.equal(await page.isVisible('#ac-automatic'), phased);
    assert.equal(await page.isVisible('#ac-manual'), phased);
    assert.equal(await page.isVisible('#ac-full'), !phased);
    assert.equal(await page.isVisible('#ac-scope'), !phased);
    if (phased) {
      await model.selectOption('sonnet');
      await effort.selectOption('high');
    } else {
      await page.getByText('该平台仅提供默认设置。').waitFor();
      assert.ok(await model.isDisabled() && await effort.isDisabled());
      await page.fill('#panel [name=paths]', 'Scripts/Agent.gd');
    }
    await send();
    await page.waitForSelector('#panel', { state: 'hidden' });
    const job = status().jobs.find(j => j.ticket === ticket);
    assert.equal(job.status, 'queued');
    assert.equal(job.provider, provider);
    assert.equal(job.dynamic, phased);
    assert.deepEqual(job.paths, phased ? [] : ['Scripts/Agent.gd']);
    assert.equal(job.model, phased ? 'sonnet' : '');
    assert.equal(job.effort, phased ? 'high' : '');
    assert.equal(dispatches.at(-1).provider, provider);
    assert.equal(status().settings.provider, 'demo');
  }
  // Simulate the isolated project picker without creating a checkout or dispatching a real job.
  const fresh = store.create({ project, title: '协调多个前置需求', description: '隔离测试' });
  const fix = store.create({ project, title: '合并需求', description: '隔离测试' });
  const info = status();
  info.settings.isolated = true;
  info.available = info.available.filter(t => [fresh.id, fix.id].includes(t.id));
  info.available.find(t => t.id === fresh.id).mayDepend = true;
  info.available.find(t => t.id === fix.id).mayDepend = false;
  info.prerequisites = [fresh, ...tickets];
  await page.route(snapshot, route => route.fulfill({ json: info }));
  await page.route(base + '/api/center/dispatch', route => route.fulfill({ status: 409, json: { error: '模拟前置拦截' } }));
  await page.goto(base + '/?project=' + project + '&view=center');
  await page.setViewportSize({ width: 390, height: 844 });
  for (const kind of ['auto', 'once']) {
    if (kind === 'once') {
      await click('language');
      await page.locator('html[lang=en]').waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await click('ac-dispatch');
    const field = page.locator('#panel [name=ticket]');
    const choices = page.locator('#ac-prerequisites');
    await field.selectOption(String(fresh.id));
    await choices.locator('summary').click();
    assert.equal(await choices.locator('input').count(), 3);
    await choices.locator('input').first().check();
    await field.selectOption(String(fix.id));
    assert.ok(await choices.isHidden());
    await field.selectOption(String(fresh.id));
    await choices.locator('summary').click();
    assert.equal(await choices.locator('input:checked').count(), 0);
    await choices.locator('input').first().check();
    await choices.locator('input').last().check();
    await choices.locator('summary').filter({ hasText: '#001 · #003' }).waitFor();
    if (kind === 'once') await choices.getByText(/Select up to 32 tickets/).waitFor();
    await checkWidth();
    await shot('center-prerequisites-' + kind);
    await page.selectOption('#panel [name=kind]', kind);
    if (kind === 'once') await page.check('#ac-manual');
    await send();
    await page.locator('#panel .error').filter({ hasText: '模拟前置拦截' }).waitFor();
    assert.deepEqual(dispatches.at(-1).dependsOn, [tickets[0].id, tickets[2].id]);
    assert.equal(!!dispatches.at(-1).dynamic, kind === 'auto');
    assert.equal(dispatches.at(-1).kind, kind);
    await page.click('#panel .modalhead [data-do=close]');
  }
  // Re-dispatch retains unavailable inputs until the producer explicitly
  // clears them. Switching tickets resets the selection to that ticket's own.
  info.available.find(t => t.id === fresh.id).dependsOn = [tickets[2].id, 999];
  await click('ac-dispatch');
  await page.selectOption('#panel [name=ticket]', String(fresh.id));
  const inherited = page.locator('#ac-prerequisites');
  await inherited.getByText(/Unavailable/).waitFor();
  assert.equal(await inherited.locator('input:checked').count(), 2);
  await page.selectOption('#panel [name=ticket]', String(fix.id));
  assert.ok(await inherited.isHidden());
  await page.selectOption('#panel [name=ticket]', String(fresh.id));
  for (const box of await inherited.locator('input').all()) await box.uncheck();
  await send();
  await page.locator('#panel .error').filter({ hasText: '模拟前置拦截' }).waitFor();
  assert.deepEqual(dispatches.at(-1).dependsOn, []);
  await page.click('#panel .modalhead [data-do=close]');
  const bound = store.createProject({ name: '手动接单超时' }).id;
  const folder = join(cwd, 'handoff');
  mkdirSync(folder);
  store.control(q => q.save(bound, { cwd: folder, provider: 'demo', engine: 'generic', model: '', mode: 'manual' }));
  const manual = store.create({ project: bound, title: '外部进程', description: '等待确认' });
  store.action(manual.id, 'claim', { actor: 'Tester' });
  clockOffset += 60 * 60_000;
  await page.goto(base + '/?project=' + bound + '&view=center');
  await click('ac-release-expired');
  assert.equal(store.get(manual.id).status, 'active');
  const released = page.waitForResponse(base + '/api/center/release-expired');
  await send();
  assert.equal((await released).status(), 200);
  assert.equal(store.get(manual.id).status, 'open');
  await page.locator('[data-do=ac-release-expired]').waitFor({ state: 'hidden' });
  const hold = store.control(q => {
    const id = q.holdWrite(bound, 'chat', 27, folder);
    q.finishWrite(id, true);
    return id;
  });
  await click('ac-release-write');
  assert.equal(center.snapshot(bound).uncertainWrites[0].id, hold);
  const confirmed = page.waitForResponse(base + '/api/center/release-write');
  await send();
  assert.equal((await confirmed).status(), 200);
  await page.locator('[data-do=ac-release-write]').waitFor({ state: 'hidden' });
  assert.deepEqual(center.snapshot(bound).uncertainWrites, []);
  assert.deepEqual(errors, []);
  console.log('Agent center browser checks passed.');
} finally {
  await browser?.close();
  server.close();
  await center.close();
  store.close();
  rmSync(cwd, { recursive: true, force: true });
}
