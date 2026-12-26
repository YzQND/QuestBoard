import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { agyFailure, classify } from './acp-errors.mjs';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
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
const writes = new Set(['edit', 'delete', 'move']);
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
  const agy = /(?:^|[\\/])agy(?:\.exe)?$/i.test(command);
  const chatSupport = agy && {
    resourceLinks: true, isolated: true,
    async catalog() {
      const { stdout } = await promisify(execFile)(command, ['models'], {
        windowsHide: true, cwd: import.meta.dirname, timeout: 30000,
      });
      const models = [];
      for (const line of stdout.split(/\r?\n/)) {
        const [id, name] = line.split('\t');
        if (id && name) models.push({ id, name });
      }
      return { models };
    },
  };
  return {
    name, limit, resume, chat: chatSupport, chatReadOnly: agy, chatNativeWrite: agy, tools: true, nativeTools: true,
    phases: false, steer: false, interrupt: true, images: true, extraRoots: true,
    create({ cwd, tools, model, effort, fetched, mcpPort, chat }) {
      if (chat) {
        if (!agy || effort) throw fault('该 ACP 配置不支持对话');
        const args = launch.args.length ? [...launch.args] : ['acp', '--disable-telemetry'];
        if (chat.attachments) args.push('--add-dir', chat.attachments);
        return resilient({ command, args, chat, model }, cwd, tools, resume);
      }
      if (model || effort) throw fault('ACP 仅支持平台默认模型和思考深度');
      return resilient({ ...launch, mcpPort }, cwd, tools, resume, fetched);
    },
  };
}

// One shared retry budget per dispatch. A fresh transport avoids stale model
// caches. After a prompt, reconnect only to the original resumable session.
function resilient(launch, cwd, tools, resume, fetched) {
  const stop = new AbortController();
  let current, session, options, attempts = 0, started = false;
  async function connect() {
    current = acpDriver(launch, cwd, tools, resume, fetched);
    session = undefined;
    session = options.id ? await current.resume(options) : await current.open(options);
  }
  async function retry(error, emit) {
    if (!error.retryable || stop.signal.aborted || fetched?.() || (started && !resume)) throw error;
    if (attempts >= 2) throw fault(error.message + '（自动重试 2 次后仍失败）');
    const seconds = [2, 5][attempts++];
    emit?.('status', error.message + '，' + seconds + ' 秒后自动重试（' + attempts + '/2）');
    await current.close();
    await delay(seconds * 1000, undefined, { signal: stop.signal });
  }
  async function open(policy, load = false) {
    if (session || stop.signal.aborted || (load && !validId(policy.id))) throw fault();
    options = { ...policy, id: load ? policy.id : undefined };
    for (;;) {
      try { await connect(); break; }
      catch (error) {
        if (!error.retryable) { await current.close(); throw error; }
        await retry(error);
      }
    }
    options.id = session.id;
    return { id: session.id, run, interrupt };
  }
  async function run(text, emit, images, refs) {
    if (started) throw fault();
    started = true;
    try {
      let reconnect = false;
      while (!stop.signal.aborted) {
        try {
          if (reconnect) await connect();
          if (stop.signal.aborted) break;
          return await session.run(text, emit, images, refs);
        } catch (error) {
          await retry(error, emit);
          reconnect = true;
        }
      }
    } catch (error) { if (!stop.signal.aborted) throw error; }
    return { status: 'interrupted' };
  }
  async function interrupt() {
    stop.abort();
    if (session) await session.interrupt();
    else await current?.close();
  }
  return {
    open: opts => open(opts),
    ...(resume && { resume: opts => open(opts, true) }),
    get info() { return attempts ? 'ACP 已重连，自动重试次数：' + attempts : ''; },
    close() { stop.abort(); return current?.close(); },
  };
}

// One stdio process per turn, with at most one outbound request pending.
export function acpDriver(launch, cwd, tools, resume, fetched) {
  let transport, bridge, pending, closed, failed, sessionId, lastMessage, roots, network, protectedMain, refusal;
  let sequence = 0, cancelled = false, started = false, answer = '';
  let activity = false, agy = false, diagnostic, spawned, stream;
  function issue(reason) {
    const error = fault(reason.message);
    error.retryable = reason.transient && !activity && !cancelled && !fetched?.();
    return error;
  }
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
    if (pending) throw fault();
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
    info.kind = call.kind ?? info.kind;
    if (writes.has(call.kind)) info.write = true;
    if (call.status != null && !['pending', 'in_progress'].includes(call.status)) info.blocked = true;
    if (call.rawInput?.ServerName === 'questboard') info.boardTool = call.rawInput.ToolName;
    // An empty update must never erase a previously reported location.
    if (call.locations != null) {
      if (!Array.isArray(call.locations)) info.blocked = true;
      else for (const location of call.locations) info.paths.add(location?.path);
    }
    calls.set(id, info);
    return info;
  }

  // Authorize one live operation, never a permanent permission. Read locations
  // can legitimately refer to the handbook, attachments or CLI tool output.
  function permission(params) {
    if (!active() || params?.sessionId !== sessionId || !Array.isArray(params.options)) return denied;
    const info = describe(params.toolCall);
    if (!info || info.blocked) return denied;
    const beforeTicket = !launch.chat && fetched?.() !== true;
    if (info.boardTool && (!tools.some(t => t.name === info.boardTool) ||
        (beforeTicket && !['questboard_read', 'questboard_guide'].includes(info.boardTool)))) return denied;
    if ((info.kind === 'fetch' && !network) || (info.kind === 'switch_mode' && protectedMain)) return denied;
    if (info.write && (protectedMain || beforeTicket || ![...info.paths].every(path => within(roots, path)))) return denied;
    const optionId = params.options.find(option => option?.kind === 'allow_once')?.optionId;
    if (!validId(optionId) || params.options.filter(o => o?.optionId === optionId).length !== 1) return denied;
    return { outcome: 'selected', optionId };
  }

  function update({ sessionId: id, update } = {}) {
    // Ignore replay during session/load, unrelated sessions and private thoughts.
    if (!active() || id !== sessionId) return;
    if (['tool_call', 'tool_call_update', 'agent_message_chunk', 'agent_thought_chunk', 'plan'].includes(update?.sessionUpdate)) activity = true;
    if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') describe(update);
    if (update?.sessionUpdate === 'tool_call') {
      answer = '';
      if (update.kind === 'read' || update.kind === 'search') stream?.('tool', update.kind);
    }
    if (update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text') return;
    const { text } = update.content;
    if (update.messageId && update.messageId !== lastMessage) answer = '';
    lastMessage = update.messageId;
    if (typeof text !== 'string' || answer.length + text.length > 1024 * 1024) return fail();
    answer += text;
    stream?.('delta', text);
  }

  function onLine(message) {
    if (failed || closed) return;
    try {
      if (message?.jsonrpc !== '2.0') return fail();
      const { id, method, params, result, error } = message;
      if (method !== undefined) {
        if (id !== undefined) {
          if (method === 'session/request_permission') {
            if (active()) activity = true;
            const outcome = typeof id === 'string' || Number.isSafeInteger(id) ? permission(params) : denied;
            if (outcome === denied && active() && params?.sessionId === sessionId) refusal = true;
            send({ id, result: { outcome } });
          } else send({ id, error: { code: -32601, message: 'Method not found' } });
        } else if (method === 'session/update') update(params);
        return;
      }
      // Never forward process output, error.data or the bridge's private config.
      if (pending && id === pending.id && error && result === undefined) {
        const why = classify([error.code, error.message, error.data?.code, error.data?.message,
          typeof error.data === 'string' ? error.data : ''].filter(x => typeof x === 'string' || typeof x === 'number')
          .map(x => String(x).slice(0, 2048)).join(' '));
        return fail(why ? issue(why) : fault());
      }
      if (!pending || id !== pending.id || error !== undefined ||
          !result || typeof result !== 'object' || Array.isArray(result)) return fail();
      pending.resolve(result);
      pending = undefined;
    } catch { fail(); }
  }

  async function open(options, load = false) {
    const grantedRoots = options.permissions?.writableRoots ?? [];
    if (closed || transport || !absolute(cwd) || options.cwd !== cwd ||
        (options.readOnly && !launch.chat) || (launch.chat && grantedRoots.length) ||
        !Array.isArray(grantedRoots) || !grantedRoots.every(absolute) || (load && (!resume || !validId(options.id)))) {
      throw fault('ACP 会话或工作区与授权不一致');
    }
    roots = [cwd, ...grantedRoots];
    if (launch.chat?.attachments) roots.push(launch.chat.attachments);
    network = options.permissions?.network ?? !!launch.chat;
    protectedMain = !!launch.chat && options.readOnly;
    spawned = Date.now();
    // In a protected turn only scratch is in the native write workspace.
    const args = protectedMain && !launch.args.includes('--sandbox') ? [...launch.args, '--sandbox'] : launch.args;
    transport = spawnLines({ ...launch, args, cwd, onLine,
      onDiagnostic: text => { diagnostic = classify(text) ?? diagnostic; },
      onExit: () => {
        // A broken transport after submission is ambiguous. Never replay it.
        if (diagnostic && !started) fail(issue(diagnostic));
        else fail(fault(diagnostic?.message));
      },
    });
    const hello = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    agy = hello.agentInfo?.name === 'Antigravity ACP Server' && /(?:^|[\\/])agy(?:\.exe)?$/i.test(launch.command);
    if (hello.protocolVersion !== 1) throw fault('需要 ACP v1 协议');
    if (resume && hello.agentCapabilities?.loadSession !== true) throw fault('ACP 代理不支持恢复会话');

    if (failed || closed) throw failed || fault();
    bridge = toolBridge(tools, active, launch.chat ? launch.chat.instructions ?? '' : undefined);
    const { command, args: bridgeArgs, env } = await bridge;
    const setup = { cwd, mcpServers: [{ name: 'questboard', command, args: bridgeArgs,
      env: Object.entries(env).map(([name, value]) => ({ name, value })) }] };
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
    if (launch.chat) {
      if (protectedMain) await request('session/set_mode', { sessionId, modeId: 'default' });
      if (launch.model) await request('session/set_model', { sessionId, modelId: launch.model });
    }
    return { id: sessionId, run, interrupt };
  }

  async function run(text, emit, images = [], refs = []) {
    if (started || closed || failed) throw failed || fault();
    started = true;
    emit('start', '已收到执行开始事件');
    const prompt = [{ type: 'text', text: launch.chat ? text : instructions + text }];
    if (launch.chat) {
      stream = emit;
      for (const url of images) {
        const [mimeType, data] = url.slice('data:'.length).split(';base64,');
        prompt.push({ type: 'image', mimeType, data });
      }
      for (const path of refs) {
        prompt.push({ type: 'resource_link', uri: pathToFileURL(path).href, name: basename(path) });
      }
    }
    const { stopReason } = await request('session/prompt', { sessionId, prompt });
    if (launch.chat && !cancelled && refusal && !answer && (stopReason === 'end_turn' || stopReason === 'cancelled'))
      return { status: 'completed', answer, notice: '本轮工具申请未获授权，平台未返回回复' };
    if (cancelled || stopReason === 'cancelled') return { status: 'interrupted' };
    if (stopReason !== 'end_turn') throw fault('ACP 代理未完成本轮执行');
    if (!activity && !fetched?.()) {
      const reason = agy && await agyFailure(transport.pid, spawned);
      if (reason) throw issue(reason);
      if (diagnostic) throw fault(diagnostic.message);
    }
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
