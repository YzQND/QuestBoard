import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { runtime } from './runtime.mjs';
import { Store } from './store.mjs';
import { createServer } from './http.mjs';
import { seed } from './sample.mjs';
import { Center } from './dispatch/center.mjs';

const store = new Store(':memory:');
seed(store);
const profile = runtime(import.meta.dirname, {});
const server = createServer(store, new Center(store, new Map(), undefined, new Map([['mcp.art', 'Art Agent']])), { guide: profile.guide });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const errors = [];
mkdirSync('test-results', { recursive: true });
let browser;
try {
  browser = await chromium.launch({ channel: process.env.QB_BROWSER || 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(6000);
  const shot = async (name) => {
    await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode().catch(() => {}))));
    await page.screenshot({ path: 'test-results/' + name + '.png' });
  };
  page.on('pageerror', (error) => {
    console.error(error);
    errors.push(error.message);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') console.error(message.text());
  });
  // Exercise copy commands without reading or replacing the user's clipboard.
  await page.addInitScript(() => {
    let value = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text) { value = text; },
      async readText() { return value; },
    } });
  });
  await page.goto(base);
  await page.waitForSelector('.card');
  assert.equal(await page.locator('.card').count(), 12);
  await shot('board');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('mobile');
  await page.setViewportSize({ width: 1366, height: 820 });
  await page.getByText('风车浮岛场景细化').click();
  await page.waitForSelector('#panel .open');
  await shot('detail');
  await page.keyboard.press('Escape');
  await page.locator('.titleline .primary').click();
  await shot('create');
  await page.keyboard.press('Escape');
  await page.locator('[data-do=list]').click();
  await shot('list');
  const click = (act, tab = page) =>
    tab
      .locator('[data-do="' + act + '"]:visible')
      .first()
      .click();
  const fill = (field, value, tab = page) => tab.locator('form [name="' + field + '"]').fill(value);
  const send = (tab = page) => tab.locator('form button.primary').click();
  await click('filter');
  await page.locator('[data-filter=category]').selectOption('场景美术');
  await click('dismiss');
  assert.equal(await page.locator('button.row').count(), 2);
  await click('clear-one');
  await page.locator('#search').fill('#010');
  assert.equal(await page.locator('button.row').count(), 1);
  await page.locator('#search').fill('');
  await click('board');
  await click('projects');
  await click('new-project');
  await fill('name', '测试项目');
  await page.click('#blank-project');
  await page.waitForSelector('.empty');
  await shot('empty');
  await click('new');
  assert.deepEqual(await page.locator('#categories option').allTextContents(), [
    '程序', '文案策划', '关卡策划', '动画', '场景美术', '技术美术', 'UI', '地编', '特效', '音频', '测试', '其他',
  ]);
  await fill('title', '优化海岛远景');
  await fill('description', '从出发平台上看不到远端的小岛。');
  await fill('category', '场景美术');
  await fill('acceptance', '保持相机高度，能看清瀑布。');
  const upload = async (file, tab = page) => {
    await tab.locator('input[type=file]').setInputFiles('sample/' + file + '.webp');
    await tab.waitForSelector('#previews img');
  };
  await upload('island');
  await send();
  await page.waitForSelector('#panel .open');
  const board = `QuestBoard（端口 ${server.address().port}）`;
  const checkPrompt = async (action, task) => {
    await click(action);
    await page.locator('.copied').waitFor();
    const prompt = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(
      prompt.replaceAll('\r\n', '\n'),
      [
        '首先阅读并遵循项目 AGENTS.md 和 ' + profile.guide + '。',
        `本次任务是作为「测试项目」项目（ID 2）的${task}。`,
        '请直接执行，持续优化、验证最终效果并反馈到 QuestBoard。',
      ].join('\n\n'),
    );
  };
  await checkPrompt('delegate', `场景美术师，处理 ${board} 需求 #013`);
  await click('preview');
  await page.waitForSelector('#viewer img');
  await click('hide');
  await click('edit');
  await fill('title', '优化海岛远景的构图');
  const provider = page.locator('#panel select[name=provider]');
  await provider.selectOption('mcp.art');
  await send();
  await page.locator('#panel .ac-alert').filter({ hasText: 'MCP' }).waitFor();
  assert.equal(store.get(13).provider, 'mcp.art');
  assert.equal(await page.locator('#panel [data-do=ac-dispatch]').count(), 0);
  await click('delegate');
  await page.locator('.copied').waitFor();
  const external = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(external, /--ticket 13 --provider mcp\.art/);
  assert.match(external, /questboard_claim/);
  await click('edit');
  await page.locator('#panel select[name=provider]:enabled').waitFor();
  assert.equal(await provider.inputValue(), 'mcp.art');
  await provider.selectOption('');
  await send();
  await page.locator('dialog h2').filter({ hasText: '优化海岛远景的构图' }).waitFor();
  const agent = await browser.newPage();
  agent.setDefaultTimeout(6000);
  agent.on('pageerror', (e) => errors.push(e.message));
  await agent.goto(base);
  await click('profile', agent);
  await fill('name', 'Art-05', agent);
  await send(agent);
  await click('detail', agent);
  await click('claim', agent);
  await click('heartbeat', agent);
  await agent.getByText('续期成功', { exact: false }).waitFor();
  await click('progress', agent);
  await fill('text', '已调整远景，准备复测。', agent);
  await send(agent);
  await click('submit', agent);
  await fill('text', '调整远景雾浓度，提升岛屿轮廓对比，保留原有相机高度。', agent);
  await fill('verification', '使用相同视角对比，远端瀑布已可见。待制作人复核。', agent);
  await upload('island', agent);
  await click('heartbeat', agent);
  await agent.locator('#lease').filter({ hasText: '续期成功' }).waitFor();
  assert.equal(
    await agent.locator('[name=text]').inputValue(),
    '调整远景雾浓度，提升岛屿轮廓对比，保留原有相机高度。',
  );
  await click('comment');
  await fill('text', '收到，检查一下逆光。');
  await send();
  await page.locator('.history').getByText('收到，检查一下逆光。').waitFor();
  await agent.waitForFunction(() => document.querySelector('#panel form')?.dataset.kind === 'submit');
  await send(agent);
  await agent.waitForSelector('.delivery');
  await page.waitForSelector('.delivery', { timeout: 11000 });
  await shot('delivery');
  await click('accept');
  await page.waitForSelector('#panel .done');
  await click('comment');
  await upload('gate');
  await click('back');
  await page.waitForSelector('#panel .done');
  await click('reopen');
  await fill('text', '补交逆光效果。');
  assert.equal(await page.locator('#previews img').count(), 0);
  await upload('gate');
  await shot('reopen-images');
  await send();
  await page.waitForSelector('#panel .open');
  await page.waitForSelector('.rework img[alt="gate.webp"]');
  await page.click('.rework [data-do=preview]');
  await page.waitForSelector('#viewer img[alt="gate.webp"]');
  await click('hide');
  const original = '从出发平台上看不到远端的小岛。';
  const revise = async (previous, next, button = 'edit', photo) => {
    await click(button);
    assert.equal(await page.inputValue('[name=reopenReason]'), previous);
    if (button === 'edit') assert.equal(await page.inputValue('[name=description]'), original);
    else assert.equal(await page.locator('[name=description]').count(), 0);
    await fill('reopenReason', next);
    if (photo) await upload(photo);
    await send();
    await page.waitForSelector('#panel .rework');
    assert.equal(await page.textContent('.rework p'), next);
  };
  await revise('补交逆光效果。', '逆光时瀑布不可见。', 'edit-reason', 'cavern');
  await revise('逆光时瀑布不可见。', '逆光时保留瀑布轮廓。');
  assert.equal(await page.locator('.rework img').count(), 2);
  await shot('reopened');
  // An API response that arrives after navigating into a comment must not overwrite that draft.
  let finishClaim;
  const delayedClaim = new Promise((resolve) => {
    finishClaim = resolve;
  });
  await page.route('**/claim', async (route) => {
    const response = await route.fetch();
    await delayedClaim;
    await route.fulfill({ response });
  });
  await click('claim');
  await click('comment');
  await fill('text', '草稿');
  const arrived = page.waitForResponse((r) => r.url().endsWith('/claim'));
  finishClaim();
  await arrived;
  await page.waitForFunction(() => document.querySelector('.lane:nth-child(2) .card'));
  assert.equal(await page.locator('[name=text]').inputValue(), '草稿');
  await click('back');
  await click('release');
  await fill('text', '让美术继续处理。');
  await send();
  await page.waitForSelector('#panel .open');
  await click('close');
  await click('guide');
  await checkPrompt('instructions', `开发者，从 ${board} 队列中领取并完成一条需求`);
  await page.locator('#scope').selectOption('场景美术');
  await page.locator('.copied').waitFor({ state: 'hidden' });
  await shot('guide');
  await checkPrompt('instructions', `场景美术师，从 ${board} 的「场景美术」分类中领取并完成一条需求`);
  await click('close');
  const [task] = store.list({ project: 2 });
  assert.equal(task.status, 'open');
  assert.equal(task.commentCount, 1);
  assert.equal(task.imageCount, 4);
  assert.deepEqual(task.images.map(i => i.name), ['island.webp']);
  assert.equal(store.get(task.id).events.filter((e) => e.action === 'accept').length, 1);
  assert.equal(store.get(task.id).events.find((e) => e.action === 'submit').images.length, 1);
  await page.goto(base + '/?project=2&ticket=' + task.id);
  await page.waitForSelector('#panel .open');
  await click('edit');
  await fill('category', '自定义职能');
  await send();
  await page.locator('#panel .meta').getByText('自定义职能').waitFor();
  assert.equal(store.get(task.id).category, '自定义职能');
  assert.equal(await page.textContent('.rework p'), '逆光时保留瀑布轮廓。');
  await click('claim');
  await page.waitForSelector('#panel .active');
  assert.equal(await page.locator('[data-do=delete], [data-do=edit-reason]').count(), 0);
  await click('submit');
  await fill('text', '已更新逆光效果。');
  await send();
  await page.waitForSelector('#panel .review');
  await click('reopen');
  await fill('text', '调整镜头。');
  await upload('airship');
  await send();
  await page.waitForSelector('#panel .open');
  assert.equal(await page.locator('.rework img').count(), 1);
  await page.waitForSelector('.rework img[alt="airship.webp"]');
  assert.equal(await page.locator('.history img[alt="gate.webp"]').count(), 1);
  await shot('returned-images');
  await revise('调整镜头。', '调整相机视角。');
  await click('edit');
  await shot('edit-rework');
  await click('back');
  await click('edit-reason');
  await shot('edit-reason');
  await fill('reopenReason', '这次不保存');
  await upload('gate');
  await click('back');
  await revise('调整相机视角。', '检查 <远景> & 近景。', 'edit-reason');
  assert.deepEqual(store.get(task.id).events.filter(e => e.action === 'reopen').map(e => e.text),
    ['逆光时保留瀑布轮廓。', '检查 <远景> & 近景。']);
  assert.deepEqual(store.get(task.id).events.filter(e => e.action === 'reopen').map(e => e.images.map(i => i.name)),
    [['gate.webp', 'cavern.webp'], ['airship.webp']]);
  await click('close');
  await page.locator('#search').fill('检查 <远景>');
  await page.locator('.card .summary').filter({ hasText: '检查 <远景> & 近景。' }).waitFor();
  await page.locator('#search').fill('');

  // Confirmation is cancellable. The other tab must stop displaying a deleted ticket.
  await click('new');
  await fill('title', '误建的需求');
  await fill('description', '可以删除。');
  await send();
  await page.waitForSelector('#panel .open');
  const duplicate = store.list({ project: task.project, q: '误建' })[0];
  await agent.goto(base + '/?project=2&ticket=' + duplicate.id);
  await agent.waitForSelector('#panel .open');
  await click('delete');
  assert.equal(await page.locator('form[data-kind=delete] b').textContent(), duplicate.title);
  assert.ok(await page.locator('[data-do=back]').evaluate(el => el === document.activeElement));
  await shot('delete-confirm');
  await click('back');
  await page.waitForSelector('#panel .open');
  assert.equal(store.get(duplicate.id).title, duplicate.title);
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('detail-mobile');
  assert.ok(await page.locator('#panel').evaluate(el => el.scrollWidth <= el.clientWidth));
  await click('delete');
  await send();
  await page.waitForSelector('#panel', { state: 'hidden' });
  await page.locator('#workspace .card').filter({ hasText: duplicate.title }).waitFor({ state: 'detached' });
  assert.equal(await page.textContent('#total'), '1');
  assert.throws(() => store.get(duplicate.id), { status: 404 });
  await agent.locator('#panel').waitFor({ state: 'hidden', timeout: 11000 });
  assert.equal(await agent.textContent('#sync'), '已同步');
  assert.deepEqual(errors, []);
  console.log('Browser checks passed.');
} finally {
  await browser?.close();
  server.close();
  store.close();
}
