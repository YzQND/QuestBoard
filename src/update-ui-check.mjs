// Offline browser checks. Mock the update service; never fetch or install a real release.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { Store } from './store.mjs';
import { createServer } from './http.mjs';

const store = new Store(':memory:');
store.createProject({ name: 'Project Demo' });
const server = createServer(store, null, { guide: '', update: {} });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({ channel: process.env.QB_BROWSER || 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1366, height: 860 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const latest = { version: '1.3.0', url: 'https://github.com/YzQND/QuestBoard/releases/tag/v1.3.0', notes: '## 新功能\n\n- **批量分派**\n- <img src=x onerror=alert(1)>', available: true };
  const data = { version: '1.2.0', latest: null, auto: true, reason: '', installing: false };
  let checks = 0, installs = 0, failure = '', restart = 0;
  await page.route('**/api/update**', route => {
    const req = route.request();
    assert.equal(req.headers()['x-questboard-control'], '1');
    const path = new URL(req.url()).pathname;
    if (path === '/api/update/check') {
      checks++;
      assert.equal(req.postDataJSON().automatic, checks === 1);
      data.latest = latest;
    } else if (path === '/api/update/settings') {
      data.auto = req.postDataJSON().auto;
    } else if (path === '/api/update/install') {
      assert.equal(req.postDataJSON().version, latest.version);
      installs++;
      if (failure) return route.fulfill({ status: 409, json: { error: failure } });
      restart = 2;
      return route.fulfill({ json: { id: String(installs) } });
    } else if (restart) {
      if (--restart) return route.abort();
      const ok = installs === 3;
      data.result = { id: String(installs), ok, message: ok ? '更新完成' : '更新失败，已恢复原版本和数据', backup: 'C:/Backup' };
      if (ok) {
        data.version = latest.version;
        data.latest = null;
      }
    }
    return route.fulfill({ json: data });
  });
  await page.goto(base);
  await page.waitForSelector('#version.available');
  await page.click('#version');
  assert.equal(await page.textContent('#update-notes strong'), '批量分派');
  assert.equal(await page.locator('#update-notes img').count(), 0);
  assert.equal(await page.getAttribute('.update-settings a', 'href'), latest.url);
  await page.uncheck('#update-auto');
  await page.waitForSelector('#update-auto:enabled');
  assert.equal(data.auto, false);
  await page.click('#update-later');
  assert.equal(await page.locator('#version.available').count(), 0);
  await page.reload();
  await page.click('#version');
  assert.equal(checks, 1);
  await page.click('#update-check');
  await page.waitForSelector('#update-check:enabled');
  assert.equal(checks, 2);
  await page.click('#update-install');
  await page.click('#update-back');
  assert.equal(installs, 0);
  async function install() {
    await page.click('#update-install');
    await page.click('#update-confirm');
  }
  failure = '还有任务或对话正在运行，请稍后再试';
  await install();
  assert.equal(await page.textContent('#panel .error'), failure);
  failure = '';
  for (const ok of [false, true]) {
    await install();
    await page.waitForSelector('.update-progress');
    await page.keyboard.press('Escape');
    assert.ok(await page.isVisible('.update-progress'));
    await page.waitForEvent('load');
    await page.waitForSelector('#toast:visible');
    assert.equal(await page.textContent('#toast'), data.result.message);
    assert.equal(await page.textContent('#version'), ok ? 'v1.3.0' : 'v1.2.0');
    await page.click('#version');
    assert.match(await page.textContent('.update-result'), /C:\/Backup/);
  }
  data.latest = { ...latest, available: false };
  await page.reload();
  await page.click('#version');
  assert.match(await page.textContent('.update-banner'), /已是最新版本/);
  assert.equal(await page.textContent('#update-notes strong'), '批量分派');
  assert.equal(await page.locator('#update-install').count(), 0);
  data.reason = 'git';
  data.latest = { ...latest, version: '1.4.0' };
  await page.keyboard.press('Escape');
  await page.click('#language');
  await page.waitForSelector('html[lang=en] #version.available');
  await page.click('#version');
  assert.equal(await page.locator('#update-install').count(), 0);
  assert.match(await page.textContent('#panel'), /Git checkout/);
  for (const width of [1440, 1200, 960, 720, 390, 320]) {
    await page.setViewportSize({ width, height: 750 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.equal(await page.evaluate(() => document.querySelector('#panel').scrollWidth <= document.querySelector('#panel').clientWidth), true);
  }
  assert.deepEqual(errors, []);
  console.log('Update UI passed · check, settings, manual upgrade, busy refusal, rollback, restart, languages and mobile layout');
} finally {
  await browser?.close();
  server.close();
  store.close();
}
