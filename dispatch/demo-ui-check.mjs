import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { demo } from '../src/demo.mjs';

const app = await demo();
let browser, page;
const errors = [];
try {
  mkdirSync('test-results', { recursive: true });
  browser = await chromium.launch({ channel: process.env.QB_BROWSER || 'msedge' });
  page = await browser.newPage({ viewport: { width: 1440, height: 990 } });
  page.setDefaultTimeout(60000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    if (!req.url().startsWith(new URL(app.url).origin + '/')) errors.push('unexpected request');
  });
  await page.goto(app.url);
  await page.waitForSelector('.wb-intro');
  await assert.rejects(app.call('settings', { cwd: app.game.dir, isolated: true, provider: 'offline', mode: 'manual' }), /临时工程/);
  const click = action => page.locator('[data-do="' + action + '"]:visible').first().click();
  const send = async () => {
    await page.locator('#panel form button.primary').click();
    await page.waitForSelector('#panel', { state: 'hidden' });
  };
  const capture = async label => {
    await page.waitForSelector('#toast', { state: 'hidden' });
    await page.screenshot({ path: 'test-results/workshop-demo-' + label + '.png', fullPage: true });
  };
  const merged = page.locator('.wb-list .ac-job').filter({ hasText: '已合入' });
  await merged.first().waitFor();
  await capture('both');
  await page.locator('.wb-list .ac-job').filter({ hasText: '待协调' }).click();
  await capture('conflict');
  await click('center');
  await page.waitForSelector('[data-do=accept-card]');
  const progress = page.locator('.review-card [data-do=ac-work]');
  await progress.waitFor();
  assert.equal(await page.locator('[data-do=accept-card]').count(), 1);
  await progress.click();
  await page.locator('#wb-item .ac-tag').filter({ hasText: '待协调' }).waitFor();
  await page.locator('#wb-item .primary[data-do=detail]').click();
  await page.locator('#panel [data-do=ac-dispatch]').click();
  await page.waitForSelector('#panel form[data-kind=ac-dispatch]');
  await send();
  await click('ac-work');
  await merged.nth(2).waitFor();
  await merged.filter({ hasText: '合并协调' }).click();
  await capture('repair');
  const { items } = await app.call('work/list');
  assert.equal(items.length, 3);
  assert.ok(items.every(v => v.state === 'merged' && app.store.get(v.ticket).status === 'review'));
  await click('center');
  const approvals = page.locator('[data-do=accept-card]');
  await approvals.nth(2).waitFor();
  await page.locator('.review-card [data-do=detail]').first().click();
  await click('accept');
  await approvals.nth(2).waitFor({ state: 'detached' });
  if (await page.locator('#panel').isVisible()) await click('close');
  await click('accept-card');
  await approvals.nth(1).waitFor({ state: 'detached' });
  await click('accept-card');
  await approvals.first().waitFor({ state: 'detached' });
  assert.ok(items.every(v => app.store.get(v.ticket).status === 'done'));
  assert.match(app.game.read('Source/Camera.cpp'), /town \? 380 : \(cliff \? 640 : 480\)/);
  assert.equal(app.game.git('status', '--porcelain'), '');
  assert.deepEqual(errors, []);
  console.log('Offline demo passed · parallel deliveries, linked repair, automatic verification and separate ticket acceptance');
} catch (error) {
  console.error(errors, await page?.locator('body').innerText({ timeout: 2000 }).catch(() => ''));
  console.error((await app.call('work/list')).items.map(v => [v.state, v.reason]));
  await page?.screenshot({ path: 'test-results/workshop-demo-error.png' }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await app.close();
  app.discard();
}
