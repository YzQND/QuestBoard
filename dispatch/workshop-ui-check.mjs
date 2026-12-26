// End-to-end UI exercise. No real board, account, game project or UE process.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { Store } from '../src/store.mjs';
import { createServer } from '../src/http.mjs';
import { Center } from './center.mjs';
import { repo } from './fixture.mjs';
import { key } from './paths.mjs';

let cleanup;
const game = repo({ after(fn) { cleanup = fn; } });
const originalSource = game.read('Source/A.cpp');
game.write('Demo.uproject', '{}');
game.write('.gitignore', 'Saved/\nIntermediate/\n');
game.git('add', 'Demo.uproject', '.gitignore');
game.git('commit', '-qm', 'mock build');
const cacheFile = 'Intermediate/Build/Win64/SharedPCH.h.pch';
const capture = 'Saved/QA/山门预览.webp';
const originalImage = readFileSync('sample/gate.webp');
const portShown = Promise.withResolvers();
const store = new Store(':memory:');
const project = store.createProject({ name: '云海行记 · 测试工程' }).id;
const ticket = store.create({ project, title: '调整山道相机跟随距离', category: '程序',
  description: '相机移出遮挡后平滑恢复，保持山门构图。' });
const demo = {
  name: '离线模拟', phases: false,
  async create({ cwd, tools }) {
    assert.notEqual(cwd, game.cwd);
    return {
      open() {
        return { id: 'ui-demo', async run() {
          const { grant } = JSON.parse((await tools.find(tool => tool.name === 'questboard_read').call({})).text);
          assert.equal(grant.workspace.path, cwd);
          const slot = tools.find(tool => tool.name === 'questboard_build_slot');
          assert.equal(JSON.parse((await slot.call({ action: 'acquire' })).text).acquired, true);
          await portShown.promise;
          await slot.call({ action: 'release' });
          game.write('Source/A.cpp', 'camera distance = 650\n', cwd);
          game.write(capture, originalImage, cwd);
          game.write(cacheFile, Buffer.alloc(1024 * 1024), cwd);
          return { status: 'completed', answer: JSON.stringify({ status: 'review', result: '完成相机跟随调节',
            verification: '离线模拟通过', files: ['Source/A.cpp'], images: [capture] }) };
        } };
      },
      async close() {},
    };
  },
};
// Fail the first UE main build, then let a user retry from the delivery view.
const builds = join(game.dir, 'builds.log');
const builders = new Map([[key(game.cwd), {
  program: process.execPath,
  args: ['-e', [
    "const fs = require('node:fs');",
    "fs.appendFileSync(process.argv[1], process.env.QB_CANDIDATE + ' ');",
    "if (!fs.existsSync(process.argv[2])) process.exitCode = 66;",
  ].join('\n'), builds, join(game.dir, 'build-ready')],
}]]);
const center = new Center(store, new Map([['demo', demo]]), undefined, undefined, builders);
center.start();
const server = createServer(store, center, { preview: true, guide: join(game.dir, 'QuestBoardForAgent.md') });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser, page;
const errors = [];
try {
  mkdirSync('test-results', { recursive: true });
  browser = await chromium.launch({ channel: process.env.QB_BROWSER || 'msedge' });
  page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(25000);
  const origin = 'http://127.0.0.1:' + server.address().port;
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => { if (!req.url().startsWith(origin + '/')) errors.push('外部请求 ' + req.url()); });
  const item = selector => page.locator(selector).first();
  const click = action => item('[data-do="' + action + '"]:visible').click();
  const form = '#panel form';
  const send = async () => {
    await page.locator(form + ' button.primary').click();
    await page.waitForSelector('#panel', { state: 'hidden' });
  };
  const tab = name => page.click('[data-tab=' + name + ']');
  const screen = async name => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: 'test-results/workshop-' + name + '.png', fullPage: true });
  };
  const notice = message => page.locator('#panel .error').filter({ hasText: message }).waitFor();
  const change = path => page.locator('[data-do=wb-pick][data-path="' + path + '"]');
  const all = page.getByRole('checkbox', { name: '全选可提交文件' });
  const version = async () => (await center.command('/api/center/work/list', { project, cwd: game.cwd })).items[0];
  await page.goto(origin);
  assert.match(await page.title(), /预览/);
  await click('center');
  await click('ac-settings');
  const retention = page.locator('form[data-kind=ac-retention]');
  const days = retention.locator('[name=retentionDays]');
  const recycle = retention.locator('[name=autoRecycle]');
  assert.ok(await recycle.isChecked());
  assert.equal(await days.inputValue(), '3');
  for (const invalid of ['-1', '1.5', '3651']) {
    await days.fill(invalid);
    assert.equal(await retention.locator('input:invalid').count(), 1);
  }
  for (const [autoRecycle, retentionDays] of [[false, 0], [true, 4]]) {
    await recycle.setChecked(autoRecycle);
    await days.fill(String(retentionDays));
    await retention.locator('button').click();
    await retention.getByText('已保存回收设置').waitFor();
    assert.deepEqual(center.snapshot(project).retention, { autoRecycle, retentionDays });
  }
  await page.fill('#panel input[name=cwd]', game.cwd);
  await page.check('#panel input[name=isolated]');
  await page.uncheck('#panel input[name=network]');
  await send();
  assert.equal(center.snapshot(project).settings.isolated, true);
  await click('ac-dispatch');
  await page.fill('#panel textarea[name=paths]', 'Source/A.cpp\nSaved/QA\nIntermediate');
  await page.check('#panel input[name=ue]');
  await send();
  await click('ac-start');
  await send();
  await page.locator('#ac-info .ac-resources').filter({ hasText: 'MCP 端口' }).waitFor();
  const port = center.snapshot(project).jobs[0].mcpPort;
  assert.ok(Number.isInteger(port) && port !== 3000);
  await page.locator('#ac-info').getByText('MCP 端口 ' + port, { exact: true }).waitFor();
  await page.locator('#ac-info').getByText('持有编译名额').waitFor();
  await page.locator('#ac-jobs .ac-job').filter({ hasText: 'MCP ' + port }).waitFor();
  await page.locator('.ac-meter b').filter({ hasText: '1 / 2' }).waitFor();
  await page.locator('.ac-slots [data-stage=running]').filter({ hasText: ticket.title }).waitFor();
  portShown.resolve();
  const failure = page.locator('.ac-slots [data-stage=buildFailed]');
  await failure.waitFor({ timeout: 60000 });
  await page.locator('#ac-controls').getByText('查看并重试主工程编译').waitFor();
  assert.equal(center.snapshot(project).active, 1);
  const failed = await version();
  assert.equal(failed.state, 'merged');
  assert.equal(failed.mainBuild.code, 66);
  await failure.click();
  await page.locator('#wb-item').getByText(/仍占用 Agent 名额/).waitFor();
  await page.click('#wb-item .wb-actions [data-do=detail]');
  await page.locator('#panel .ac-alert').filter({ hasText: '主工程编译尚未通过' }).waitFor();
  assert.equal(await page.locator('#panel [data-do=accept]').count(), 0);
  await page.locator('#panel [data-do=ac-work]').filter({ hasText: '查看并重试主工程编译' }).click();
  store.control(q => q.finishWrite(q.holdWrite(project, 'build', failed.job, game.cwd), true));
  await page.locator('[data-do=wb-retry-build]:disabled').waitFor();
  await click('ac-release-write');
  await send();
  await page.locator('[data-do=wb-retry-build]:enabled').waitFor();
  assert.deepEqual(center.snapshot(project).uncertainWrites, []);
  game.write('build-ready', 'ok', game.dir);
  await click('wb-retry-build');
  await page.locator('#panel').getByText(/不会重复合入/).waitFor();
  await send();
  await page.locator('#wb-item').getByText('主工程编译成功', { exact: true }).waitFor();
  await page.locator('.ac-slots').waitFor({ state: 'hidden' });
  assert.equal(center.snapshot(project).active, 0);
  await page.waitForSelector('#wb-item .wb-actions [data-do=detail]', { timeout: 60000 });
  const v = await version();
  assert.equal(v.state, 'merged');
  assert.equal(v.merged, failed.merged);
  assert.deepEqual(readFileSync(builds, 'utf8').trim().split(' '), [failed.merged, failed.merged]);
  assert.equal(store.get(ticket.id).events.filter(e => e.action === 'merge').length, 1);
  assert.equal(v.evidence.method, 'checkout');
  assert.equal(store.get(ticket.id).status, 'review');
  assert.equal(game.git('rev-parse', 'HEAD'), v.plan.candidate);
  assert.equal(game.read('Source/A.cpp'), 'camera distance = 650\n');
  assert.equal(game.read('Source/A.cpp', v.verifyPath), 'camera distance = 650\n');
  assert.equal(await page.locator('[data-do=wb-load], [data-do=wb-publish], [data-do=wb-pass]').count(), 0);
  const receipt = store.get(ticket.id).events.find(e => e.action === 'submit');
  assert.deepEqual(receipt.images.map(i => i.name), ['山门预览.webp']);
  assert.deepEqual(v.files, ['Source/A.cpp']);
  assert.ok(existsSync(join(v.task.path, cacheFile)));
  await page.click('#wb-item .wb-actions [data-do=detail]');
  await page.locator('.delivery img[alt="山门预览.webp"]').waitFor();
  await page.click('.delivery [data-do=preview]');
  await page.waitForFunction(() => document.querySelector('#viewer img')?.naturalWidth > 0);
  await click('hide');
  await screen('delivery-images');
  await page.click('#panel [data-do=close]');
  await click('wb-diff');
  await page.locator('#panel .add').filter({ hasText: 'camera distance' }).waitFor();
  await page.click('#panel [data-do=close]');
  await screen('verify');
  await page.setViewportSize({ width: 390, height: 844 });
  await screen('mobile');
  await page.setViewportSize({ width: 1440, height: 940 });
  await click('center');
  await page.waitForSelector('[data-do=accept-card]');
  await screen('approve');
  await click('accept-card');
  await page.waitForSelector('[data-do=accept-card]', { state: 'detached' });
  assert.equal(store.get(ticket.id).status, 'done');
  assert.equal(game.git('rev-parse', 'HEAD'), v.plan.candidate);
  assert.ok(await page.locator('#panel').isHidden());
  await click('center');
  await click('ac-work');
  await page.locator('.wb-cache').filter({ hasText: '已清理 1 个缓存文件，合计 1.0 MiB' }).waitFor({ timeout: 60000 });
  assert.ok(!existsSync(join(v.task.path, cacheFile)));
  assert.ok(originalImage.equals(readFileSync(join(v.task.path, capture))));
  await screen('cache');
  await tab('history');
  const history = page.locator('#wb-history');
  await history.getByText('验收后保留 4 天', { exact: false }).waitFor();
  await click('wb-pin');
  await send();
  await history.getByText('已永久保留工作区').waitFor();
  assert.ok((await version()).pinned);
  await click('wb-pin');
  await send();
  await history.getByText('永久保留工作区', { exact: true }).waitFor();
  assert.equal((await version()).pinned, false);
  await tab('deliveries');
  // Only the test owns the original image. Even an empty ignored Saved/
  // folder prevents the separate manual retirement of the worktree.
  unlinkSync(join(v.task.path, capture));
  rmdirSync(join(v.task.path, 'Saved/QA'));
  rmdirSync(join(v.task.path, 'Saved'));
  await click('wb-retire');
  await send();
  assert.ok((await version()).retiredAt);
  assert.ok(originalImage.equals(store.image(receipt.images[0].id).data));
  assert.equal(game.git('rev-parse', 'refs/heads/' + v.task.name), v.plan.tip);
  // The original checkout is gone. Both operations must leave main untouched
  // until the producer approves a newly verified delivery.
  for (const [mode, expected] of [['latest', originalSource], ['redo', 'camera distance = 650\n']]) {
    const before = game.read('Source/A.cpp');
    await tab('history');
    await history.getByText(/工作区已回收/).waitFor();
    if (mode === 'redo') await history.getByText(/已撤销/).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await screen('history-' + mode);
    await history.locator(`[data-do=wb-preview][data-mode=${mode}]`).click();
    await page.locator('#panel .wb-impact code').filter({ hasText: 'Source/A.cpp' }).waitFor();
    await screen('preview-' + mode);
    await page.locator('#panel input[type=checkbox]').check();
    await page.setViewportSize({ width: 1440, height: 940 });
    await send();
    await page.waitForSelector('[data-do=wb-load]', { timeout: 60000 });
    const delivery = await version();
    assert.equal(delivery.operation.kind, mode === 'redo' ? 'redo' : 'undo');
    assert.deepEqual(delivery.operation.jobs, [v.job]);
    assert.equal(store.get(ticket.id).status, 'done');
    assert.equal(game.read('Source/A.cpp'), before);
    await click('wb-load');
    await send();
    await page.waitForSelector('[data-do=wb-pass]');
    assert.equal(game.read('Source/A.cpp', (await version()).verifyPath), expected);
    await click('wb-pass');
    await send();
    await page.waitForSelector('[data-do=wb-publish]');
    assert.equal(game.read('Source/A.cpp'), before);
    await click('wb-publish');
    await send();
    assert.equal(game.read('Source/A.cpp'), expected);
    await page.waitForSelector('#wb-item .wb-actions [data-do=detail]');
    await click('center');
    await page.click(`[data-do=accept-card][data-id="${delivery.ticket}"]`);
    await page.waitForSelector('[data-do=accept-card]', { state: 'detached' });
    assert.equal(store.get(delivery.ticket).status, 'done');
    // The acceptance can start a separate cleanup worker. Let it finish before
    // exercising another file operation against the same project.
    const deadline = Date.now() + 60000;
    while (['pending', 'running'].includes((await version()).cacheCleanup?.state)) {
      assert.ok(Date.now() < deadline, 'cache cleanup did not finish');
      await delay(150);
    }
    await click('center');
    await click('ac-work');
    await page.waitForSelector('#wb-item');
  }
  // A later, conflicting text edit offers a separate, unassigned ticket.
  // No driver starts and the checkout must still hold the producer's edit.
  game.write('Source/A.cpp', 'new camera edit\n');
  game.git('commit', '-qam', 'later manual change');
  await tab('history');
  await history.locator('[data-do=wb-preview][data-mode=latest]').click();
  await page.locator('#panel input[type=checkbox]').check();
  await page.getByRole('button', { name: '创建冲突协调需求' }).click();
  await page.locator('#panel [data-do=ac-dispatch]').waitFor();
  const coordination = center.snapshot(project).available.find(t => t.historyDraft);
  assert.ok(coordination);
  assert.deepEqual(center.snapshot(project).jobs.filter(job => job.ticket === coordination.id), []);
  assert.equal(game.read('Source/A.cpp'), 'new camera edit\n');
  await page.click('#panel [data-do=detail]');
  await page.locator('#panel .ac-alert').filter({ hasText: '手动分派冲突协调需求' }).waitFor();
  await page.click('#panel [data-do=close]');
  await tab('changes');
  await all.waitFor();
  assert.ok(await all.isDisabled());
  await tab('tree');
  await page.waitForSelector('[data-do=wb-new]');
  await screen('tree');
  await page.click('[data-do=wb-open][data-path="notes.md"]');
  await page.fill('#panel textarea[name=text]', '人工备注\n');
  game.write('notes.md', '刚由外部编辑器保存\n');
  await page.click(form + ' button.primary');
  await notice('磁盘上的文件已更新');
  assert.match(game.read('notes.md'), /外部编辑器/);
  await page.click('.wb-conflict summary');
  await page.locator('.wb-conflict pre').filter({ hasText: '外部编辑器' }).waitFor();
  await click('wb-save-copy');
  await page.fill('#panel input[name=filename]', 'notes-copy.md');
  await send();
  assert.equal(game.read('notes-copy.md'), '人工备注\n');
  assert.match(game.read('notes.md'), /外部编辑器/);
  await page.click('[data-do=wb-folder][data-path=Source]');
  await page.waitForSelector('[data-path="Source/B.cpp"]');
  await click('wb-new');
  await page.fill('#panel [name=filename]', '跟随参数.md');
  await page.fill('#panel [name=text]', '初始构图\n');
  await send();
  assert.equal(game.read('Source/跟随参数.md'), '初始构图\n');
  // A save refresh must stay in Source instead of resetting to the root.
  await page.waitForSelector('[data-do=wb-open][data-path="Source/跟随参数.md"]');
  game.write('Source/staged.cpp', 'external\n');
  await tab('changes');
  await change('Source/staged.cpp').waitFor();
  assert.ok(await change('Source/staged.cpp').isEnabled());
  await tab('tree');
  game.git('add', '--', 'Source/staged.cpp');
  await tab('changes');
  await change('Source/staged.cpp').waitFor();
  const checked = () => page.locator('[data-do=wb-pick]:checked').count();
  assert.ok(await change('Source/staged.cpp').isDisabled());
  await all.click();
  assert.equal(await checked(), 3);
  assert.ok(await all.isChecked());
  assert.ok(!await change('Source/staged.cpp').isChecked());
  await all.click();
  assert.equal(await checked(), 0);
  assert.ok(await page.locator('[data-do=wb-commit]').isDisabled());
  await change('Source/跟随参数.md').click();
  assert.ok(await all.evaluate(box => box.indeterminate));
  await page.click('[data-do=wb-diff][data-path="Source/跟随参数.md"]');
  await page.locator('#panel .add').filter({ hasText: '初始构图' }).waitFor();
  await page.click('#panel [data-do=close]');
  game.write('Source/B.cpp', '外部修改\n');
  // The next poll must see external edits without discarding valid selections.
  await change('Source/B.cpp').waitFor();
  assert.ok(await change('Source/跟随参数.md').isChecked());
  assert.equal(await checked(), 1);
  assert.ok(await all.evaluate(box => box.indeterminate));
  await screen('changes');
  await click('wb-commit');
  await page.selectOption('#panel [name=ticket]', String(ticket.id));
  await page.fill('#panel [name=message]', '记录相机跟随参数');
  await send();
  assert.equal(game.git('log', '-1', '--format=%s'), '记录相机跟随参数');
  assert.match(game.git('log', '-1', '--format=%B'), /QuestBoard-Ticket: #1/);
  assert.match(store.get(ticket.id).events.at(-1).text, /人工提交.*\n记录相机跟随参数/);
  assert.match(game.git('status', '--short'), /notes\.md/);
  assert.equal(game.git('diff', '--cached', '--name-only'), 'Source/staged.cpp');
  await page.reload();
  await page.waitForSelector('#wb-item');
  await tab('changes');
  await change('notes.md').check();
  game.write('notes.md', '新变更\n');
  await page.getByText(/部分已选文件发生变化/).waitFor();
  assert.ok(!await change('notes.md').isChecked());
  await click('center');
  await page.waitForSelector('#wb-badge:visible');
  await page.setViewportSize({ width: 390, height: 844 });
  await screen('notice');
  await page.click('#wb-badge');
  await change('Source/B.cpp').waitFor();
  assert.ok(await page.locator('#wb-badge').isHidden());
  for (let i = 0; i < 257; i++) game.write('Source/batch/' + i + '.cpp', 'draft');
  await click('wb-refresh');
  await change('Source/batch/256.cpp').waitFor();
  await all.click();
  assert.equal(await checked(), 260);
  assert.ok(await page.locator('[data-do=wb-commit]').isDisabled());
  await click('wb-first-batch');
  assert.equal(await checked(), 256);
  assert.ok(await all.evaluate(box => box.indeterminate));
  assert.ok(await page.locator('[data-do=wb-commit]').isEnabled());
  assert.ok(!await change('Source/staged.cpp').isChecked());
  await screen('batch');
  assert.deepEqual(errors, []);
  console.log('Workshop UI passed · integration, retention, pinning, undo/redo after removal, browsing, stale save, scoped commit and mobile');
} catch (error) {
  console.error(errors, await page?.locator('body').innerText({ timeout: 2000 }).catch(() => ''));
  await page?.screenshot({ path: 'test-results/workshop-error.png', fullPage: true }).catch(() => {});
  throw error;
} finally {
  portShown.resolve();
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  await center.close();
  store.close();
  cleanup();
}
