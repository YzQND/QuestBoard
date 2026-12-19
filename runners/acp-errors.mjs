import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Only fixed labels cross the adapter boundary. Never expose messages, URLs or payloads.
export function classify(text) {
  if (typeof text !== 'string') return;
  if (/unauthenticated|unauthorized|invalid[_ ]grant|login required|not logged in|permission denied|forbidden|\b40[13]\b/i.test(text))
    return { message: 'ACP 登录或访问授权失败，请检查平台账号和权限' };
  if (/\bquota\b|rate[ _-]?limit|resource[ _-]exhausted|\b429\b/i.test(text))
    return { message: 'ACP 平台限流或额度不足，请检查可用额度' };
  const cause = [
    [/\b(?:ECONNRESET|EPIPE|EOF)\b|connection reset|socket hang up/i, '连接提前关闭'],
    [/TLS handshake timeout|ETIMEDOUT|i\/o timeout|connect timeout/i, '网络连接超时'],
    [/EAI_AGAIN|temporary failure in name resolution/i, 'DNS 暂时不可用'],
    [/\b(?:502|503|504)\b|service unavailable/i, '上游服务暂时不可用'],
  ].find(([pattern]) => pattern.test(text))?.[1];
  if (cause) return { transient: true, message: 'ACP 网络异常：' + cause };
  if (/plan model not specified|model not found|invalid model/i.test(text))
    return { message: 'ACP 未能加载有效模型，请检查平台默认模型' };
}

// agy may report end_turn when executor construction actually failed.
// Require both a model request failure and a failed executor in this attempt.
export function modelFailure(log) {
  const lines = log.split('\n');
  const stop = lines.findLastIndex(line => /failed to construct executor: plan model not specified/i.test(line));
  if (stop < 0) return;
  const issue = lines.slice(0, stop)
    .map(line => line.match(/failed to get (?:model (?:config|infos)|load code assist response).*$/i)?.[0])
    .map(classify).filter(Boolean);
  const reason = issue.find(item => !item.transient) ?? issue.at(-1) ?? classify(lines[stop]);
  return { ...reason, message: 'Antigravity 获取模型配置失败。' + reason.message };
}

// Use only the local server process's own fresh log. Read a bounded tail once;
// previous runs, custom paths and unrelated CLI sessions must not affect a ticket.
export async function agyFailure(pid, since) {
  if (!Number.isSafeInteger(pid)) return;
  const dir = join(homedir(), '.gemini', 'antigravity-cli', 'log');
  try {
    const files = await readdir(dir, { withFileTypes: true });
    const file = files.filter(f => f.isFile() && f.name.startsWith('acp-server-') && f.name.endsWith('-' + pid + '.log'))
      .map(f => f.name).sort().at(-1);
    if (!file) return;
    const handle = await open(join(dir, file), 'r');
    try {
      const { birthtimeMs, size } = await handle.stat();
      if (birthtimeMs < since - 1000) return;
      const data = Buffer.alloc(Math.min(size, 65536));
      const { bytesRead } = await handle.read(data, 0, data.length, size - data.length);
      return modelFailure(data.toString('utf8', 0, bytesRead));
    } finally { await handle.close(); }
  } catch { /* Optional diagnostics must never block a valid response. */ }
}
