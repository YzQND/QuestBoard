import { isAbsolute, relative, sep } from 'node:path';
import { scopes } from '../dispatch/resources.mjs';
import { toolBridge } from './bridge.mjs';
import { spawnLines } from './process.mjs';

const instructions = 'First use the questboard MCP server to call questboard_read({}) for the current ticket ' +
  'and questboard_guide({}) for QuestBoardForAgent.md. Use these tools instead of opening the handbook path below. ' +
  'Choose your own tools within the ticket grant. Return the final JSON specified by the handbook.\n\n';
const fault = (message = 'ACP 连接异常，请检查本地代理和登录状态') =>
  Object.assign(new Error(message), { safe: true, pause: true });
const validId = id => typeof id === 'string' && id.trim() && id.length <= 1024 && !/\p{Cc}/u.test(id);

const absolute = path => typeof path === 'string' && isAbsolute(path) &&
  (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
const kinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think']);
const denied = { outcome: 'cancelled' };

// ACP locations are hints, not a sandbox. Reject conflicting reported paths
// using the board's existing link and alias checks. Never inspect commands.
function within(roots, path) {
  if (!absolute(path) || /[\\/]\.\.(?:[\\/]|$)/.test(path)) return false;
  return roots.some(root => {
    const child = relative(root, path);
    if (!child) return true;
    if (isAbsolute(child) || child === '..' || child.startsWith('..' + sep)) return false;
    try { scopes(root, [child]); return true; }
    catch { return false; }
  });
}

// Only register explicitly trusted local agents. Their own native tools must
// enforce the ticket's workspace and network grant, even without a callback.
export function acpAdapter({ name, command, args = [], mcpOnly, resume = false, limit }) {
  if ((mcpOnly !== undefined && typeof mcpOnly !== 'boolean') || typeof resume !== 'boolean' ||
      !absolute(command) || /\0|\.(cmd|bat|ps1)$/i.test(command) ||
      !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error('Invalid ACP configuration. Use an absolute executable path.');
  }
  const launch = { command, args: [...args] };
  return {
    name, limit, resume, tools: true, nativeTools: true,
    phases: false, steer: false, interrupt: true, images: true, extraRoots: true,
    create({ cwd, tools, model, effort, fetched }) {
      if (model || effort) throw fault('ACP 仅支持平台默认模型和思考深度');
      return driver(launch, cwd, tools, resume, fetched);
    },
  };
}

// One stdio process and one ticket-scoped bridge per turn. With this lifecycle
// at most one outbound request is pending, even when the agent calls us back.
function driver(launch, cwd, tools, resume, fetched) {
  let transport, bridge, pending, closed, failed, sessionId, lastMessage, roots, network;
  let sequence = 0, cancelled = false, started = false, answer = '';
  const active = () => pending?.method === 'session/prompt' && !cancelled && !closed && !failed;

  function fail(error = fault()) {
    failed ??= error;
    pending?.reject(failed);
    pending = undefined;
  }

  function send(message) {
    if (failed || closed) throw failed || fault();
    try { transport.send({ jsonrpc: '2.0', ...message }); }
    catch { fail(); throw failed; }
  }

  async function request(method, params) {
    if (pending || failed || closed) throw failed || fault();
    const id = ++sequence;
    send({ id, method, params });
    pending = { method, id, ...Promise.withResolvers() };
    // Center owns the prompt deadline and cancellation grace period.
    const timer = method !== 'session/prompt' && setTimeout(() => fail(fault('ACP 会话启动超时')), 30000);
    try { return await pending.promise; }
    finally { clearTimeout(timer); }
  }

  // A permission request can contain only toolCallId. Resolve it against
  // updates from this live prompt, never another session or replayed history.
  const calls = new Map();
  function describe(call) {
    const id = call?.toolCallId;
    if (!validId(id)) return;
    const info = calls.get(id) ?? { paths: new Set() };
    info.kind ??= call.kind;
    if ((call.kind != null && call.kind !== info.kind) ||
        (call.status != null && !['pending', 'in_progress'].includes(call.status))) info.blocked = true;
    // An empty update must never erase a previously reported location.
    if (call.locations != null) {
      if (!Array.isArray(call.locations)) info.blocked = true;
      else for (const location of call.locations) info.paths.add(location?.path);
    }
    calls.set(id, info);
    return info;
  }

  // Some agents request approval even for the MCP call that fetches the ticket.
  // Match only the structured target of a tool we offered, never its display title.
  function initialRead(call) {
    const input = call.rawInput;
    return call.kind === 'execute' && call.name === 'call_mcp_tool' && input?.ServerName === 'questboard' &&
      (input.ToolName === 'questboard_read' || input.ToolName === 'questboard_guide') &&
      tools.some(tool => tool.name === input.ToolName);
  }

  function permission(params) {
    if (!active() || params?.sessionId !== sessionId || !Array.isArray(params.options)) return denied;
    const info = describe(params.toolCall);
    if (!info || info.blocked || !(kinds.has(info.kind) || (info.kind === 'fetch' && network)) ||
        ![...info.paths].every(path => within(roots, path))) return denied;
    if (fetched?.() !== true && (info.paths.size || !initialRead(params.toolCall))) return denied;
    const choices = params.options.filter(option => option?.kind === 'allow_once');
    const optionId = choices[0]?.optionId;
    if (choices.length !== 1 || !validId(optionId) ||
        params.options.filter(option => option?.optionId === optionId).length !== 1) return denied;
    return { outcome: 'selected', optionId };
  }

  function update({ sessionId: id, update } = {}) {
    // Ignore replay during session/load, unrelated sessions and private thoughts.
    if (!active() || id !== sessionId) return;
    if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') describe(update);
    if (update?.sessionUpdate === 'tool_call') answer = '';
    if (update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text') return;
    const { text } = update.content;
    if (update.messageId && update.messageId !== lastMessage) answer = '';
    lastMessage = update.messageId;
    if (typeof text !== 'string' || answer.length + text.length > 1024 * 1024) return fail();
    answer += text;
  }

  function onLine(message) {
    if (failed || closed) return;
    try {
      if (message?.jsonrpc !== '2.0') return fail();
      const { id, method, params, result, error } = message;
      if (method !== undefined) {
        if (id !== undefined) {
          if (method === 'session/request_permission') {
            const outcome = typeof id === 'string' || Number.isSafeInteger(id) ? permission(params) : denied;
            send({ id, result: { outcome } });
          } else send({ id, error: { code: -32601, message: 'Method not found' } });
        } else if (method === 'session/update') update(params);
        return;
      }
      // Never forward process output, error.data or the bridge's private config.
      if (!pending || id !== pending.id || error !== undefined ||
          !result || typeof result !== 'object' || Array.isArray(result)) return fail();
      pending.resolve(result);
      pending = undefined;
    } catch { fail(); }
  }

  async function open(options, load = false) {
    const grantedRoots = options.permissions?.writableRoots ?? [];
    if (closed || transport || !absolute(cwd) || options.cwd !== cwd || options.readOnly ||
        !Array.isArray(grantedRoots) || !grantedRoots.every(absolute) || (load && (!resume || !validId(options.id)))) {
      throw fault('ACP 会话或工作区与授权不一致');
    }
    roots = [cwd, ...grantedRoots];
    network = options.permissions?.network === true;
    transport = spawnLines({ ...launch, cwd, onLine, onExit: () => fail() });
    const hello = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (hello.protocolVersion !== 1) throw fault('需要 ACP v1 协议');
    if (resume && hello.agentCapabilities?.loadSession !== true) throw fault('ACP 代理不支持恢复会话');

    if (failed || closed) throw failed || fault();
    bridge = toolBridge(tools, active);
    const { command, args, env } = await bridge;
    const mcpServers = [{ name: 'questboard', command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })) }];
    const setup = { cwd, mcpServers };
    const support = hello.agentCapabilities?.sessionCapabilities?.additionalDirectories;
    // ACP v1 advertises this extension with an object. Always resend this
    // turn's complete list on load, even when an earlier grant was broader.
    if (support && typeof support === 'object' && !Array.isArray(support)) setup.additionalDirectories = roots.slice(1);
    const result = load
      ? await request('session/load', { sessionId: options.id, ...setup })
      : await request('session/new', setup);
    sessionId = load ? options.id : result.sessionId;
    const reported = result.additionalDirectories ?? [];
    if (!validId(sessionId) || (result.sessionId !== undefined && result.sessionId !== sessionId) ||
        (result.cwd !== undefined && result.cwd !== cwd) || !Array.isArray(reported) ||
        !reported.every(path => absolute(path) && setup.additionalDirectories?.some(root => !relative(root, path)))) {
      throw fault('ACP 会话或工作区与授权不一致');
    }
    return { id: sessionId, run, interrupt };
  }

  async function run(text, emit) {
    if (started || closed || failed) throw failed || fault();
    started = true;
    emit('start', '已收到执行开始事件');
    const prompt = [{ type: 'text', text: instructions + text }];
    const { stopReason } = await request('session/prompt', { sessionId, prompt });
    if (cancelled || stopReason === 'cancelled') return { status: 'interrupted' };
    if (stopReason !== 'end_turn') throw fault('ACP 代理未完成本轮执行');
    return { status: 'completed', answer };
  }

  async function interrupt() {
    if (!active()) return;
    cancelled = true;
    send({ method: 'session/cancel', params: { sessionId } });
  }

  async function shutdown() {
    try { await interrupt(); }
    finally {
      fail();
      try { await (await bridge)?.close(); }
      finally { await transport?.close(); }
    }
  }

  return {
    open: options => open(options),
    ...(resume && { resume: options => open(options, true) }),
    close() { return closed ??= shutdown(); },
  };
}
