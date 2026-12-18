// Browser integration with an isolated SQLite store and a simulated local picker.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { Store } from './store.mjs';
import { Center } from '../dispatch/center.mjs';
import { seed } from './sample.mjs';
import { createServer } from './http.mjs';

const store = new Store(':memory:');
seed(store);
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'qb-onboard-')));
const empty = join(root, 'New Game');
const existing = join(root, 'Demo & 世界');
mkdirSync(empty);
mkdirSync(join(existing, 'docs', 'standards'), { recursive: true });
const readme = join(existing, 'docs', 'standards', 'Programming.md');
writeFileSync(readme, '# Existing');
const center = new Center(store, new Map([['offline', {
  name: 'Offline', async catalog() { throw new Error('Simulated offline provider'); },
}]]));
const command = center.command.bind(center);
const choices = ['', existing];
center.command = (path, body) => path === '/api/center/project-folder'
  ? { cwd: choices.shift() } : command(path, body);
const server = createServer(store, center, { guide: join(root, 'QuestBoardForAgent.md') });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const errors = [];
let browser;
try {
  mkdirSync('test-results', { recursive: true });
  browser = await chromium.launch({ channel: process.env.QB_BROWSER || 'msedge' });
  const desktop = { width: 1440, height: 960 };
  const page = await browser.newPage({ viewport: desktop });
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => { if (!req.url().startsWith(base + '/')) errors.push('Unexpected request'); });
  page.setDefaultTimeout(7000);
  await page.addInitScript(() => {
    let value = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text) { value = text; }, async readText() { return value; },
    } });
  });
  const shot = async name => {
    await page.evaluate(() => Promise.all([...document.images].map(img => img.decode().catch(() => {}))));
    await page.mouse.move(1, 1);
    await page.screenshot({ path: 'test-results/' + name + '.png', animations: 'disabled' });
  };
  const add = async () => {
    await page.click('#project');
    await page.click('#pop [data-do=new-project]');
    await page.waitForSelector('form[data-kind=project]');
  };
  const field = key => page.locator('#panel [name="' + key + '"]');
  const submit = () => page.click('.project-dialog button[type=submit]');
  const close = () => page.click('#panel .modalhead [data-do=close]');
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const fit = () => page.evaluate(() => [document.documentElement, document.querySelector('#panel')]
    .every(el => el.scrollWidth <= el.clientWidth + 1));
  const switchTo = async lang => {
    await page.click('#language');
    await page.waitForSelector('html[lang="' + lang + '"] #project b');
  };
  const fill = async en => {
    await field('name').fill(en ? 'Windward' : '风之群岛');
    await field('engine').fill('Godot 4');
    await field('genre').fill(en ? 'Exploration' : '冒险探索');
    await field('idea').fill(en ? 'Glide between floating islands and collect parts to repair an airship.' : '在浮岛间滑翔，收集散落的零件，修好飞艇。');
  };
  await page.goto(base);
  await page.waitForSelector('.card');
  await shot('home-zh');
  await add();
  await fill(false);
  await shot('project');
  await close();
  await switchTo('en');
  await page.waitForSelector('.card');
  await shot('board-en');
  assert.equal(await page.locator('.card').count(), 12);
  assert.doesNotMatch(await page.locator('#tickets').innerText(), /\p{Script=Han}/u);
  await page.fill('#search', 'windmill');
  assert.equal(await page.locator('.card').count(), 1);
  await page.locator('.card').click();
  await page.waitForSelector('#panel.detail');
  assert.doesNotMatch(await page.locator('#panel').innerText(), /\p{Script=Han}/u);
  await close();
  await page.reload();
  await page.waitForSelector('html[lang=en] .card');
  await add();
  await fill(true);
  await shot('project-en');
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await fit(), 'wizard overflow, width ' + width);
    if (width === 390) await shot('project-mobile');
  }
  await page.setViewportSize(desktop);
  await field('cwd').fill(existing);
  await submit();
  await page.locator('#panel .error').filter({ hasText: 'empty folder' }).waitFor();
  assert.equal(store.projects().length, 1);
  await field('cwd').fill(empty);
  await submit();
  const prompt = await page.locator('#setup-prompt').inputValue();
  for (const required of ['Godot 4', 'Exploration', 'Glide between', 'docs/standards/', '#013', empty]) {
    assert.ok(prompt.includes(required), 'missing setup instruction: ' + required);
  }
  await page.click('#copy-setup');
  assert.equal(await clipboard(), prompt);
  await page.click('#panel [data-do=detail]');
  await page.click('#panel [data-do=delegate]');
  await page.waitForSelector('#panel .copied');
  assert.equal(await clipboard(), prompt);
  await page.click('#panel [data-do=edit]');
  const agent = field('provider');
  await agent.selectOption('mcp');
  assert.ok((await agent.locator('option:checked').textContent()).includes('External'));
  assert.ok(await fit());
  await page.click('#panel button.primary');
  await page.getByText(/Waiting for an external agent/).waitFor();
  await page.click('#panel [data-do=delegate]');
  await page.waitForSelector('#panel .copied');
  assert.match(await clipboard(), /--project 2 --actor NAME --ticket 13/);
  assert.equal(store.get(13).provider, 'mcp');
  await close();
  // An MCP-only user can review and save engine settings without a managed CLI.
  await page.click('#center-toggle');
  await page.click('[data-do=ac-settings]');
  await page.getByText(/keep existing model preferences/).waitFor();
  assert.equal(await field('engine').inputValue(), 'Godot 4');
  assert.equal(await field('provider').isVisible(), false);
  assert.ok(await fit());
  await page.click('#panel button.primary');
  await page.waitForSelector('#panel', { state: 'hidden' });
  assert.equal(center.snapshot(2).settings.engineProfile, 'godot');
  assert.equal(center.snapshot(2).available.length, 0);
  await page.click('#center-toggle');
  assert.deepEqual(readdirSync(empty), []);
  assert.equal(center.snapshot(2).settings.cwd, empty);
  assert.equal(store.get(13).kind, 'setup');
  assert.equal(store.get(13).status, 'open');
  assert.equal(store.get(13).priority, 'P0');
  await switchTo('zh-CN');
  await page.getByText('Set up Windward', { exact: false }).first().waitFor();
  await add();
  await page.click('[data-mode=existing]');
  assert.equal(await field('engine').isVisible(), false);
  await page.click('#choose-folder');
  await page.waitForSelector('#choose-folder:enabled');
  assert.equal(await field('cwd').inputValue(), '');
  await page.click('#choose-folder');
  await page.waitForFunction(() => document.querySelector('#project-cwd').value !== '');
  assert.equal(await field('cwd').inputValue(), existing);
  await submit();
  await page.waitForSelector('#workspace .empty');
  assert.equal(await page.locator('#project b').innerText(), 'Demo & 世界');
  assert.equal(store.list({ project: 3 }).length, 0);
  assert.equal(center.snapshot(3).settings.cwd, existing);
  assert.equal(readFileSync(readme, 'utf8'), '# Existing');
  assert.deepEqual(readdirSync(existing), ['docs']);
  await add();
  await fill(false);
  await field('idea').fill('保留 </textarea> 文本');
  await submit();
  assert.match(await page.locator('#setup-prompt').inputValue(), /保留 <\/textarea> 文本/);
  assert.equal(center.snapshot(4).settings.cwd, '');
  assert.equal(store.get(14).lang, 'zh');
  await close();
  await switchTo('en');
  await page.click('#center-toggle');
  await page.waitForSelector('#ac-summary:not(:empty)');
  assert.doesNotMatch(await page.locator('#ac-summary').innerText(), /undefined|调度默认暂停/);
  await shot('center-en');
  assert.deepEqual(errors, []);
  console.log('Language switching, mobile layout, new and existing projects, prompts and folder isolation passed.');
} finally {
  await browser?.close();
  server.close();
  await center.close();
  store.close();
  rmSync(root, { recursive: true, force: true });
}
