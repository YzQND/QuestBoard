// Local, disposable product walkthrough. No login, model, remote, real
// project, fixed port or production database. Only the Git operations are real.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { createServer } from './http.mjs';
import { Center } from '../dispatch/center.mjs';
import { key } from '../dispatch/resources.mjs';
import { repo } from '../dispatch/fixture.mjs';

const script = fileURLToPath(import.meta.url);
const file = 'Source/Camera.cpp';
const camera = expression => 'int CameraDistance(bool cliff, bool town)\n{\n    return ' + expression + ';\n}\n';
const versions = [camera('480'), camera('cliff ? 640 : 480'), camera('town ? 380 : 480'),
  camera('town ? 380 : (cliff ? 640 : 480)')];

function validate() {
  const { QB_CANDIDATE: candidate, QB_VERIFY_DIR: directory } = process.env;
  if (!directory || key(directory) !== key(process.cwd()) || !candidate) throw new Error('仅可在演示验证区运行');
  const code = readFileSync(join(directory, file), 'utf8').replaceAll('\r\n', '\n');
  if (!versions.slice(1).includes(code)) throw new Error('演示源文件与预设结果不一致，请人工检查');
  console.log('离线检查通过。相机逻辑符合演示预期，无待解决的冲突标记。未启动 UE。');
  console.log('QB_RESULT=' + JSON.stringify({ candidate, directory, passed: 2, failed: 0, skipped: 0 }));
}

function offline(game) {
  let serial = 0;
  return {
    name: '离线演示', resume: true, phases: true,
    async create({ tools, cwd }) {
      const open = ({ id = 'offline-' + (++serial), readOnly }) => ({
        id,
        async run(_, emit) {
          const tool = name => tools.find(t => t.name === name);
          const { grant, ticket } = JSON.parse((await tool('questboard_read').call({})).text);
          const answer = data => ({ status: 'completed', answer: JSON.stringify(data) });
          const blocked = result => answer({ status: 'blocked', result, verification: '演示边界检查' });
          const repair = grant.workspace?.repair;
          if (grant.workspace?.path !== cwd || dirname(dirname(cwd)) !== game.dir ||
              (!repair && ticket > 2)) return blocked('演示仅处理预设任务及关联的合并需求。');
          if (readOnly) return answer({ status: 'resources', paths: [file], exclusive: false,
            ue: false, reason: '修改相机跟随距离' });
          if (!grant.exclusive && !grant.paths.includes(file)) return blocked('请授权 Source/Camera.cpp');
          if (repair) {
            for (const ref of repair.sources) await tool('questboard_source').call({ ticket: ref.ticket });
          }
          emit('message', '模拟开发。仅修改临时工程内的 ' + file);
          game.write(file, versions[repair ? 3 : ticket], cwd);
          return answer({ status: 'review', files: [file], verification: '离线样例源文件检查，等待独立组合验证',
            result: repair ? '保留两种距离规则，同时成立时优先使用城镇规则。' :
              ticket === 1 ? '山崖场景拉远至 640。' : '城镇场景收近至 380。' });
        },
      });
      return { open, resume: open, async close() {} };
    },
  };
}

export async function demo() {
  let discard;
  const game = repo({ after(clean) { discard = clean; } });
  game.write(file, versions[0]);
  game.git('add', '--', file);
  game.git('commit', '-qm', '初始相机距离');
  const store = new Store(':memory:');
  const project = store.createProject({ name: '山城镜头 · 离线演示' }).id;
  const tickets = [
    ['山崖远景扩大相机距离', '进入山崖时距离 640，避免遮挡。'],
    ['城镇街巷收近相机', '进入城镇时距离 380，保留街巷构图。'],
  ].map(([title, description]) => store.create({ project, title, description, category: '程序',
    acceptance: '非指定场景维持原规则。城镇与山崖重叠时优先使用城镇规则。' }));
  class DemoCenter extends Center {
    async command(path, body) {
      if (/(?:settings|standards|catalog)$/.test(path) &&
          (body.project !== project || (body.cwd && body.cwd !== game.cwd) ||
            (path.endsWith('/settings') && (!body.isolated || body.network || body.channelRoots)))) {
        throw Object.assign(new Error('离线演示仅可使用预设的临时工程和隔离配置'), { status: 409 });
      }
      return super.command(path, body);
    }
  }
  const validator = { program: process.execPath, args: [script, '--verify'], minPassed: 2, auto: true };
  const center = new DemoCenter(store, new Map([['offline', offline(game)]]), new Map([[key(game.cwd), validator]]));
  const server = createServer(store, center, { preview: true, demo: true, guide: join(import.meta.dirname, '..', 'QuestBoardForAgent.md') });
  const call = (action, body = {}) => center.command('/api/center/' + action, { project, cwd: game.cwd, ...body });
  const close = async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await center.close();
    store.close();
  };
  try {
    center.start();
    await call('settings', { provider: 'offline', mode: 'manual', isolated: true, network: false, gitCommit: true });
    for (const ticket of tickets) {
      await call('dispatch', { ticket: ticket.id, revision: ticket.revision, kind: 'once',
        dynamic: false, ue: false, paths: [file] });
    }
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    center.port = server.address().port;
    await call('start');
    const url = 'http://127.0.0.1:' + center.port + '/?project=' + project + '&view=work';
    return { url, close, discard, call, game, store };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] === script) {
  if (process.argv.includes('--verify')) validate();
  else {
    const app = await demo();
    console.log('QuestBoard 离线演示  ' + app.url + '\n临时工程  ' + app.game.dir);
    console.log('Ctrl+C 退出。演示看板只存于内存，临时目录保留在本机。');
    if (process.argv.includes('--open') && process.platform === 'win32') {
      spawn('explorer.exe', [app.url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
      if (!stopping) {
        stopping = true;
        await app.close();
      }
    });
  }
}
