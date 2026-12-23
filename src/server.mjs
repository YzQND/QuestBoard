import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runtime } from './runtime.mjs';
import { loadBuilders } from '../dispatch/main-build.mjs';
import { loadValidators } from '../dispatch/validator.mjs';
import { spawn } from 'node:child_process';
import { Store } from './store.mjs';
import { createServer } from './http.mjs';
import { seed } from './sample.mjs';
import { detect, findCli } from '../runners/detect.mjs';
import { autoRegister, loadExternal, loadProviders } from '../runners/index.mjs';
import { Center } from '../dispatch/center.mjs';

const profile = runtime();
const { port, url, dir, preview } = profile;
mkdirSync(dir, { recursive: true });
const builders = loadBuilders(join(dir, 'builders.json'));
const validators = loadValidators(join(dir, 'validators.json'));
const external = loadExternal(join(dir, 'agents.json'));
const providers = await loadProviders(join(dir, 'runners.json'));
const customAgy = providers.has('antigravity');
if (!customAgy) autoRegister(providers, findCli('agy'));
const store = new Store(join(dir, 'questboard.sqlite'));
const center = new Center(store, providers, validators, external, builders);
center.port = port;
const server = createServer(store, center, profile);

function open() {
  if (process.argv.includes('--open') && process.platform === 'win32') {
    spawn('explorer.exe', [url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  }
}
server.on('error', async (error) => {
  store.close();
  if (error.code === 'EADDRINUSE') {
    const result = await fetch(url + '/api/health', { signal: AbortSignal.timeout(2000), redirect: 'error' })
      .then((r) => r.json())
      .catch(() => null);
    if (result?.app === 'QuestBoard') {
      console.log('QuestBoard 已在运行', url);
      open();
      return;
    }
  }
  console.error(error.message);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  try { center.start(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    server.close(() => store.close());
    return;
  }
  if (!store.projects().length && process.env.QUESTBOARD_NO_SAMPLE !== '1') seed(store);
  console.log((preview ? 'QuestBoard 开发预览  ' : 'QuestBoard  ') + url + '\n' + dir + '\nCtrl+C 停止服务');
  open();
  detect(providers.has('antigravity')).then(status => {
    const label = ok => ok ? '已找到 / found' : '未找到 / missing';
    console.log('Agent CLI (未检查登录 / sign-in unchecked)');
    console.log('  Codex             ' + label(status.codex));
    console.log('  Claude Code       ' + label(status.claude));
    console.log('  Google Antigravity ' + (customAgy ? '手动配置 / configured' : label(status.antigravity)));
  });
});
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    const stopped = new Promise(resolve => server.close(resolve));
    await Promise.all([stopped, center.close(), server.chat.close()]);
    store.close();
  });
}
