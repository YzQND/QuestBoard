import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { toolBridge } from './bridge.mjs';
import { spawnLines } from './process.mjs';

const missing = '未找到 Claude Code，请安装官方 CLI 或设置 QUESTBOARD_CLAUDE_BIN';
const failure = 'Claude Code 执行失败，请检查 CLI 版本、登录状态和可用额度';
const mismatch = 'Claude Code 会话或工具与授权不一致';
const fault = (message = failure) => Object.assign(new Error(message), { safe: true, pause: true });
const aliases = ['sonnet', 'opus', 'haiku'];
const efforts = ['low', 'medium', 'high'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const prefix = 'mcp__questboard__';
const instructions = 'Call mcp__questboard__questboard_read({}) for THIS turn, and mcp__questboard__questboard_guide({}) ' +
  'for the handbook before any project work. Use your native tools within the current grant. ' +
  'Return one final JSON object as specified in the handbook.\n\n';

export function executable() {
  const override = process.env.QUESTBOARD_CLAUDE_BIN;
  const windows = process.platform === 'win32';
  const paths = [...(process.env.PATH || '').split(delimiter), join(homedir(), '.local', 'bin')];
  const candidates = override ? [override] : paths.filter(isAbsolute).flatMap(dir => windows
    ? [join(dir, 'claude.exe'), join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')]
    : [join(dir, 'claude')]);
  for (const path of candidates) {
    if (!isAbsolute(path) || (windows && !/\.exe$/i.test(path))) continue;
    try { if (statSync(path).isFile()) return path; } catch {}
  }
  throw fault(missing);
}

export const claude = {
  name: 'Claude Code', chat: true, tools: true, nativeTools: true, images: true,
  resume: true, phases: true, interrupt: true, steer: false, extraRoots: true,
  catalog() {
    executable();
    return { models: aliases.map(id => ({ id, efforts: id === 'haiku' ? [] : efforts.map(id => ({ id })) })) };
  },
  create: options => claudeDriver(options, { command: executable() }),
};

function chatPrompt(id, text, images) {
  const content = [{ type: 'text', text }];
  for (const url of images) {
    const [mime, data] = url.slice('data:'.length).split(';base64,');
    content.push({ type: 'image', source: { type: 'base64', media_type: mime, data } });
  }
  return JSON.stringify({ type: 'user', session_id: id, parent_tool_use_id: null,
    message: { role: 'user', content } }) + '\n';
}

// The CLI owns execution, permissions, login and session persistence.
// Rebuild flags on every turn, including when resuming after a grant change.
export function claudeDriver({ cwd, tools, model, effort, mcpPort, chat }, { command, args = [] }) {
  if ((model && !aliases.includes(model)) || (effort && (!efforts.includes(effort) || !model || model === 'haiku')))
    throw fault(mismatch);
  const allowed = tools.map(t => prefix + t.name);
  let transport, bridge, opened = false, active = false, started = false, interrupted = false, closed;

  async function open(options, resume = false) {
    const id = resume ? options.id : randomUUID();
    const { readOnly = false, permissions = {} } = options;
    const { network = false, writableRoots = [] } = permissions;
    if (closed || opened || options.cwd !== cwd || typeof id !== 'string' || !uuid.test(id) ||
        typeof readOnly !== 'boolean' || typeof network !== 'boolean' || !Array.isArray(writableRoots) ||
        (readOnly && writableRoots.length) || writableRoots.some(p => typeof p !== 'string' || !isAbsolute(p) || p.includes('\0')))
      throw fault(mismatch);
    opened = true;
    const web = ['WebFetch', 'WebSearch'];
    const limited = readOnly || !!chat;
    const webEnabled = network && !chat;
    const native = ['Read', 'Glob', 'Grep', ...(webEnabled ? web : [])];
    if (chat && !readOnly) native.push('Edit', 'Write');
    const flags = [...args, '-p', '--output-format', 'stream-json', '--verbose', resume ? '--resume' : '--session-id', id];
    bridge = toolBridge(tools.map(tool => ({ ...tool, _meta: { 'anthropic/maxResultSizeChars': 500000 } })),
      () => active, chat ? '' : undefined);
    const relay = await bridge;
    const env = { ENABLE_TOOL_SEARCH: 'false', ...relay.env };
    const config = { mcpServers: { questboard: { command: relay.command, args: relay.args } } };
    flags.push('--mcp-config', JSON.stringify(config));
    if (chat) {
      env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = '1';
      flags.push('--input-format', 'stream-json', '--include-partial-messages');
      if (chat.instructions) flags.push('--append-system-prompt', chat.instructions);
      if (chat.attachments) flags.push('--add-dir', chat.attachments);
    }
    flags.push('--permission-mode', readOnly ? 'dontAsk' : 'acceptEdits');
    if (limited) {
      flags.push('--tools', ...native, '--strict-mcp-config',
        '--disable-slash-commands', '--settings', JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false }));
    } else if (writableRoots.length) flags.push('--add-dir', ...writableRoots);
    flags.push('--allowedTools', ...allowed, ...(limited ? [] : ['Bash', 'PowerShell']), ...(webEnabled ? web : []));
    if (!webEnabled) flags.push('--disallowedTools', ...web);
    if (model) flags.push('--model', model);
    if (effort) flags.push('--effort', effort);

    async function run(text, emit, images = []) {
      if (closed || started) throw fault();
      started = true;
      const done = Promise.withResolvers();
      let initialized = false, result, error;
      function onLine(event) {
        if (interrupted || closed || result !== undefined || error) return;
        if (event.session_id && event.session_id !== id) error = fault(mismatch);
        if (event.type === 'system' && event.subtype === 'init') {
          if (event.session_id !== id || !Array.isArray(event.tools) ||
              !allowed.every(tool => event.tools.includes(tool)) || event.tools.some(tool =>
                typeof tool !== 'string' || (tool.startsWith(prefix) && !allowed.includes(tool)) ||
                (limited && tool !== 'EndConversation' && !native.includes(tool) && !allowed.includes(tool)))) {
            error = fault(mismatch);
          } else {
            initialized = active = true;
            emit('start', '已收到执行开始事件');
          }
        }
        if (chat && event.type === 'stream_event') {
          const { delta, content_block: block } = event.event;
          if (delta?.type === 'text_delta') emit('delta', delta.text);
          if (block?.type === 'tool_use' && native.includes(block.name)) emit('tool', block.name);
        }
        if (event.type === 'result') {
          if (!initialized || event.session_id !== id || event.is_error || event.subtype !== 'success' ||
              typeof event.result !== 'string' || event.result.length > 1024 * 1024) error = fault();
          else result = event.result;
          active = false;
        }
        if (error) { active = false; void transport.close().catch(() => done.resolve(null)); }
      }
      try {
        const prompt = chat ? chatPrompt(id, text, images) : instructions + text;
        transport = spawnLines({ command, args: flags, cwd, claude: true, mcpPort, env,
          onLine, onExit: code => done.resolve(code) });
        transport.end(prompt);
        const code = await done.promise;
        if (interrupted) return { status: 'interrupted' };
        if (error || code !== 0 || result === undefined) throw error || fault();
        return { status: 'completed', answer: result };
      } finally { active = false; }
    }
    return { id, run, async interrupt() {
      interrupted = true;
      active = false;
      await transport?.close();
    } };
  }

  async function shutdown() {
    active = false;
    try { await (await bridge)?.close(); }
    finally { await transport?.close(); }
  }
  return {
    open: options => open(options), resume: options => open(options, true),
    close() { return closed ??= shutdown(); },
  };
}
