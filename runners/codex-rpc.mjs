import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { agentEnvironment } from './process.mjs';

export const stop = message => Object.assign(new Error(message), { safe: true, pause: true });

function requestFailure(method, error) {
  const busy = method === 'thread/resume' && error.code === -32600 &&
    /already has an active writer/i.test(error.message);
  const message = busy
    ? '另一客户端正在控制该 Codex 会话。请确认该客户端已释放会话后再继续。'
    : `Codex 无法执行 ${method}，请检查登录、配置与会话状态`;
  return Object.assign(stop(message), { rpcCode: error.code });
}

let bundled;
// An Explorer-launched board may have a different PATH from the desktop app's terminal.
// Select the packaged CLI, never the similarly named GUI executable.
export async function executable() {
  if (process.env.QUESTBOARD_CODEX_BIN) return process.env.QUESTBOARD_CODEX_BIN;
  if (process.platform !== 'win32') return 'codex';
  for (const entry of (process.env.PATH || '').split(';')) {
    const file = join(entry.replaceAll('"', ''), 'codex.exe');
    if (isAbsolute(file) && existsSync(file)) return file;
  }
  if (bundled && existsSync(bundled)) return bundled;
  const query = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8;',
    'Get-AppxPackage -Name OpenAI.Codex | ForEach-Object {',
    'Get-ChildItem -LiteralPath $_.InstallLocation -Filter codex.exe -File -Depth 3 -Recurse -ErrorAction SilentlyContinue',
    '} | Where-Object { $_.Directory.Name -eq "resources" } | Select-Object -First 1 -ExpandProperty FullName',
  ].join(' ');
  try {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query],
      { windowsHide: true, timeout: 10000, cwd: import.meta.dirname });
    const file = stdout.trim();
    if (isAbsolute(file) && existsSync(file)) return bundled = file;
  } catch { /* Missing or disabled package manager. */ }
  throw stop('找不到 Codex，请安装官方客户端或配置 QUESTBOARD_CODEX_BIN 指向 CLI 可执行文件');
}

// Use a private stdio pipe. Never reuse an app process, capture stderr, or log RPC payloads.
export function connect({ bin = process.env.QUESTBOARD_CODEX_BIN || 'codex', notify, disconnected, lab, callTool, mcpPort }) {
  const env = agentEnvironment(mcpPort);
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_|CODEX_|QUESTBOARD_)/i.test(key) && key !== 'CODEX_HOME') delete env[key];
  }
  // Resolve the executable outside the potentially untrusted game directory.
  const child = spawn(bin, ['app-server', '--stdio'], {
    cwd: import.meta.dirname, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pending = new Map();
  let next = 0;
  let failure, closing;
  function fail(reason) {
    if (failure) return;
    failure = stop(reason);
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
    disconnected?.(failure);
  }
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => fail('无法启动 Codex，请检查 PATH 或 QUESTBOARD_CODEX_BIN'));
  child.on('close', () => fail('Codex 连接已关闭'));
  child.stdin.on('error', () => fail('Codex 写入连接中断'));
  const write = message => child.stdin.write(JSON.stringify(message) + '\n');
  const stream = createInterface({ input: child.stdout });
  stream.on('error', () => fail('Codex 读取连接中断'));
  stream.on('line', async line => {
    if (failure) return;
    try {
      const msg = JSON.parse(line);
      if (msg.method && msg.id != null) {
        // Only this one server request can cross the private pipe. No approvals or credentials.
        if (msg.method === 'item/tool/call' && callTool) {
          const result = await callTool(msg.params);
          if (!failure && !closing) write({ id: msg.id, result });
        } else {
          write({ id: msg.id, error: { code: -32601, message: 'Interactive requests unsupported' } });
        }
      } else if (msg.method) {
        notify?.(msg.method, msg.params);
      } else {
        const request = pending.get(msg.id);
        if (msg.error) request?.reject(requestFailure(request.method, msg.error));
        else request?.resolve(msg.result);
      }
    } catch { fail('无法处理 Codex 消息'); }
  });
  return {
    async call(method, params = {}) {
      if (failure) throw failure;
      if (closing) throw stop('Codex 连接正在关闭');
      const id = ++next;
      const request = Promise.withResolvers();
      pending.set(id, { ...request, method });
      const timer = setTimeout(() => request.reject(stop(`Codex ${method} 响应超时`)), 30000);
      try {
        write({ id, method, params });
        return await request.promise;
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
    async init() {
      await this.call('initialize', {
        ...(!lab || callTool ? { capabilities: { experimentalApi: true } } : {}),
        clientInfo: lab
          ? { name: 'questboard_lab', title: 'QuestBoard Lab', version: '0.1.0' }
          : { name: 'questboard', title: 'QuestBoard', version: '1.0.0' },
      });
      write({ method: 'initialized' });
    },
    async close() {
      if (closing) return closing;
      const timer = setTimeout(() => child.kill(), 3000);
      closing = closed.finally(() => clearTimeout(timer));
      child.stdin.end();
      return closing;
    },
  };
}
