import { isAbsolute, relative } from 'node:path';
import { connect, stop, executable } from './codex-rpc.mjs';
import { mcpEnvironment } from './process.mjs';

const LAB = 'Isolated QuestBoard check. Do not inspect any files, workspaces, or conversations. No tools except a single wait if explicitly requested. Do not change anything.';

export function newChatLink(cwd, prompt) {
  return `codex://new?path=${encodeURIComponent(cwd)}&prompt=${encodeURIComponent(prompt)}`;
}

export function sessionLink(id) {
  return `codex://threads/${encodeURIComponent(id)}`;
}

function checkLogin(account, config) {
  if (account?.type !== 'chatgpt' || !config || (config.model_provider ?? 'openai') !== 'openai'
      || config.openai_base_url || config.model_providers?.openai || config.forced_login_method === 'api'
      || (config.chatgpt_base_url && !/^https:\/\/chatgpt\.com(\/backend-api)?\/?$/.test(config.chatgpt_base_url))) {
    throw stop('仅支持官方 ChatGPT 登录，请检查账户和模型提供方配置');
  }
}

const capped = snapshot => snapshot?.rateLimitReachedType || snapshot?.spendControlReached === true
  || [snapshot?.primary, snapshot?.secondary].some(window => window?.usedPercent >= 100);

export function subscription({ account, config, limits }) {
  checkLogin(account, config);
  if (limits?.ordinaryUsageAllowed !== true || capped(limits.rateLimits)) {
    throw stop('无法确认订阅内的用量可用，请在 Codex 检查账户额度');
  }
  const used = [limits.rateLimits?.primary, limits.rateLimits?.secondary]
    .filter(bucket => Number.isFinite(bucket?.usedPercent)).map(bucket => bucket.usedPercent + '%');
  return `ChatGPT 登录已验证，订阅用量可用${used.length ? '。已用 ' + used.join(' / ') : ''}`;
}

function imageUrl(url) {
  if (typeof url !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]+=*$/.test(url)) {
    throw Object.assign(new Error('仅支持本地 PNG、JPEG、WebP 图片'), { safe: true });
  }
  return url;
}

function input(text, images = []) {
  return [{ type: 'text', text }, ...images.map(url => ({ type: 'image', url: imageUrl(url) }))];
}

function executionError(error) {
  const kind = error?.codexErrorInfo;
  if (typeof kind === 'string' && /limit|budget|capacity|overload/i.test(kind)) {
    return stop('Codex 额度或服务容量受限，已停止请求，请检查账户');
  }
  if (typeof kind === 'string' && /policy|denied|denials|unauthorized/i.test(kind)) {
    return stop('Codex 账户、权限或安全策略限制了此请求，请人工检查');
  }
  return stop('Codex 执行出错，已停止请求，请检查连接和会话状态');
}

function publicMessage(text) {
  return text.replace(/\b(?:sk-[\w-]{12,}|Bearer\s+[\w./+=-]+)|data:image\/[\w.+-]+;base64,[\w+/=]+/gi, '[已隐藏]');
}

export const codex = options => createDriver(options);
export const codexLab = options => createDriver(options, true);

async function initialize(rpc, cwd) {
  await rpc.init();
  const { config } = await rpc.call('config/read', { cwd: cwd || undefined, includeLayers: false });
  const { account } = await rpc.call('account/read', { refreshToken: false });
  checkLogin(account, config);
  return { account, config };
}

// Only publish selectable options. Configuration, credentials and account details stay local.
export async function codexCatalog({ cwd, bin } = {}, transport = connect) {
  if (transport === connect && !bin) bin = await executable();
  const rpc = transport({ bin });
  try {
    const { config } = await initialize(rpc, cwd);
    const models = new Map();
    const seen = new Set();
    let cursor, suggested;
    do {
      const page = await rpc.call('model/list', { modelProvider: 'openai', includeHidden: false, limit: 100, cursor });
      if (!Array.isArray(page?.data)) throw stop('Codex 返回的模型列表无效');
      for (const item of page.data) {
        const id = item?.model;
        if (item?.hidden || typeof id !== 'string' || !id || models.has(id)) continue;
        const levels = new Map();
        for (const option of item.supportedReasoningEfforts ?? []) {
          const level = option?.reasoningEffort;
          if (typeof level !== 'string' || !level) continue;
          levels.set(level, { id: level, name: option.displayName || level[0].toUpperCase() + level.slice(1) });
        }
        const defaultEffort = levels.has(item.defaultReasoningEffort) ? item.defaultReasoningEffort : '';
        models.set(id, { id, name: item.displayName || id, efforts: [...levels.values()], defaultEffort });
        if (item.isDefault) suggested = id;
      }
      cursor = page.nextCursor;
      if (seen.has(cursor)) throw stop('Codex 模型列表分页重复');
      seen.add(cursor);
    } while (cursor);
    if (!models.size) throw stop('Codex 未返回可选模型，请检查账户与版本');
    const selected = models.get(config.model) ?? models.get(suggested);
    const configured = config.model_reasoning_effort;
    const defaultEffort = selected?.efforts.some(option => option.id === configured)
      ? configured : selected?.defaultEffort ?? '';
    return { models: [...models.values()], defaultModel: selected?.id ?? '', defaultEffort };
  } finally {
    await rpc.close();
  }
}

// App Server owns project identities. Never assume the board or desktop ID is interchangeable.
async function projectFor(rpc, cwd) {
  let cursor, match;
  const seen = new Set();
  do {
    const page = await rpc.call('project/list', { limit: 100, cursor });
    for (const project of page.data) {
      const roots = project.roots;
      if (!roots?.some(({ path }) => isAbsolute(path) && !relative(cwd, path))) continue;
      // No implicit access to siblings, no guesses between projects sharing a folder.
      if (match || roots.length !== 1 || !project.id) return;
      match = project.id;
    }
    cursor = page.nextCursor;
    if (seen.has(cursor)) return;
    seen.add(cursor);
  } while (cursor);
  return match;
}

// Older clients can reject optional metadata methods. Connection and policy errors stay fatal.
const unsupported = error => [-32601, -32602, -32600].includes(error.rpcCode);

function sameRoots(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length &&
    actual.every(p => typeof p === 'string' && isAbsolute(p)) &&
    expected.every(p => actual.some(other => !relative(p, other)));
}

// Rebuild the entire grant on resume, including when the previous phase held extra roots.
function access(limited, permissions = {}, defaultNetwork = false) {
  const { network = defaultNetwork, writableRoots = [] } = permissions ?? {};
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions) ||
      typeof network !== 'boolean' || !Array.isArray(writableRoots) ||
      writableRoots.some((p, i) => typeof p !== 'string' || !isAbsolute(p) || p.includes('\0') ||
        writableRoots.slice(0, i).some(other => !relative(p, other)))) {
    throw stop('执行阶段的网络或目录授权无效');
  }
  const roots = limited ? [] : [...writableRoots];
  const config = {};
  // Start read-only. The native turn policy can add network without filesystem writes.
  if (limited && network) {
    return { network: false, roots, settings: { sandbox: 'read-only', config },
      turn: { sandboxPolicy: { type: 'readOnly', networkAccess: true } } };
  }
  if (!limited) {
    config['sandbox_workspace_write.network_access'] = network;
    config['sandbox_workspace_write.writable_roots'] = roots;
    config['sandbox_workspace_write.exclude_tmpdir_env_var'] = false;
    config['sandbox_workspace_write.exclude_slash_tmp'] = false;
  }
  return { network, roots, settings: { sandbox: limited ? 'read-only' : 'workspace-write', config } };
}

// The app-server environment alone is insufficient when a shell inherits
// only core variables. Add just this grant to an existing allowlist, without
// replacing the user's other shell settings or writing global configuration.
function shellOverrides(port, policy) {
  const config = {};
  if (port == null) return config;
  const env = mcpEnvironment(port);
  for (const [name, value] of Object.entries(env)) {
    config['shell_environment_policy.set.' + name] = value;
  }
  if (Object.values(policy?.filters ?? {}).includes('include')) {
    for (const name of Object.keys(env)) config['shell_environment_policy.filters.' + name] = 'include';
  } else if (policy?.include_only?.length) {
    config['shell_environment_policy.include_only'] = [...new Set([...policy.include_only, ...Object.keys(env)])];
  }
  return config;
}

export async function createDriver({ cwd: root, bin, model, effort, tools = [], mcpPort, chat }, lab = false, transport = connect) {
  if (transport === connect && !bin) bin = await executable();
  const port = lab ? undefined : mcpPort;
  const running = new Map();
  const readers = new Map((lab ? [] : tools).map(tool => [tool.name, tool]));
  let halted, shell;
  function halt(error) {
    if (halted) return;
    halted = error;
    for (const task of running.values()) task.reject(error);
  }
  async function callTool(params) {
    const task = running.get(params?.threadId);
    const reader = readers.get(params?.tool);
    const denied = { success: false, errorMessage: '无法读取该资源，请核对当前需求和工具参数' };
    const active = () => task?.turnId && task.turnId === params.turnId && !halted &&
      !task.stopping && !task.finished && running.get(params.threadId) === task;
    if (!reader || !active() || params.namespace != null || !params.arguments ||
        typeof params.arguments !== 'object' || Array.isArray(params.arguments)) return denied;
    try {
      const { text, image } = await reader.call(params.arguments);
      if (!active() || typeof text !== 'string') return denied;
      const contentItems = [{ type: 'inputText', text }];
      if (image !== undefined) contentItems.push({ type: 'inputImage', imageUrl: imageUrl(image) });
      return { success: true, contentItems };
    } catch { return denied; }
  }
  const rpc = transport({
    bin, lab, mcpPort: port, disconnected: halt,
    callTool: readers.size ? callTool : undefined,
    notify(method, params) {
      if (method === 'account/updated' && params.authMode !== 'chatgpt') {
        return halt(stop('Codex 登录状态发生变化，请检查账户'));
      }
      if (method === 'account/rateLimits/updated' &&
          (params.ordinaryUsageAllowed === false || capped(params.rateLimits))) {
        return halt(stop('Codex 已报告用量限制，请检查额度后再继续'));
      }
      if (method === 'guardianWarning'
          || (method === 'warning' && /account|rate.?limit|quota|suspend|abuse|safety|policy|security|usage.?limit|unauthori|账户|账号|额度|限流|安全|封禁/i.test(params.message))) {
        return halt(stop('Codex 发出账户或安全警告，请人工检查后再继续'));
      }
      const task = running.get(params?.threadId);
      if (!task || halted) return;
      const { turn, item } = params;
      const turnId = turn?.id ?? params.turnId;
      if (task.turnId && turnId && turnId !== task.turnId) return;
      switch (method) {
        case 'error':
          // Let the official client reconnect a dropped stream within the same turn.
          // Never start a replacement turn, or continue after an HTTP or account error.
          if (params.willRetry === true &&
              params.error?.codexErrorInfo?.responseStreamDisconnected?.httpStatusCode === null) {
            task.emit('status', 'Codex 正在恢复当前轮次的网络连接');
            return;
          }
          return halt(executionError(params.error));
        case 'turn/started':
          task.turnId = turn.id;
          task.emit('start', '已收到执行开始事件');
          break;
        case 'item/agentMessage/delta':
          if (chat) task.emit('delta', params.delta);
          break;
        case 'item/started':
        case 'item/completed': {
          const done = method === 'item/completed';
          if (done && item.type === 'agentMessage') {
            task.answer = publicMessage(item.text);
            task.emit('message', task.answer);
          }
          const label = { commandExecution: '本地命令', fileChange: '文件修改', mcpToolCall: '外部工具', webSearch: '联网搜索' }[item.type];
          if (label) task.emit('tool', label + (done ? (item.status === 'failed' ? '失败' : '结束') : '开始'));
          break;
        }
        case 'turn/completed':
          task.finished = true;
          if (turn.status === 'completed' || turn.status === 'interrupted') {
            task.resolve({ status: turn.status, answer: task.answer });
          } else halt(executionError(turn.error));
      }
    },
  });

  function checkReady() {
    if (halted) throw halted;
  }

  function cancel(threadId, task) {
    if (task.turnId && !task.stopping) {
      task.stopping = true;
      rpc.call('turn/interrupt', { threadId, turnId: task.turnId }).catch(() => {});
    }
  }

  async function close() {
    // Flush outstanding interrupt requests before closing the private pipe on shutdown.
    for (const [id, task] of running) cancel(id, task);
    halt(stop('Codex 执行连接已关闭'));
    await rpc.close();
  }

  async function open({ cwd = root, id, save = !lab, readOnly = false, title, permissions } = {}) {
    checkReady();
    if (!lab && relative(root, cwd)) throw stop('工作目录与授权目录不一致');
    if (typeof readOnly !== 'boolean') throw stop('执行阶段的读写权限无效');
    // A phase boundary requires a fresh start/resume response confirming the effective sandbox.
    const limited = lab || readOnly;
    const grant = lab ? access(true) : access(limited, permissions, !!chat);
    const autoReview = chat && !limited;
    const settings = {
      cwd, model: model || undefined, modelProvider: 'openai',
      ...(autoReview ? { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' } : { approvalPolicy: 'never' }),
      ...grant.settings,
      ...(lab ? { developerInstructions: LAB } : { runtimeWorkspaceRoots: [cwd] }),
    };
    if (lab) settings.config['features.multi_agent'] = false;
    if (chat?.instructions) settings.developerInstructions = chat.instructions;
    if (effort) settings.config.model_reasoning_effort = effort;
    Object.assign(settings.config, shell);
    // The server persists specs on start and restores them on resume. Callbacks
    // are always bound locally to the current dispatch, never to stored content.
    if (!id && readers.size) {
      settings.dynamicTools = [...readers.values()].map(({ name, description, inputSchema }) => ({
        type: 'function', name, description, inputSchema, deferLoading: false,
      }));
    }
    const organize = !id && !lab && save && title;
    const notices = [];
    if (organize) {
      try {
        const projectId = await projectFor(rpc, cwd);
        if (projectId) settings.projectId = projectId;
        else notices.push('未唯一匹配单目录 Codex 项目，可通过「查看会话」打开。');
      } catch (error) {
        if (!unsupported(error)) throw error;
        notices.push('当前 Codex 接口不支持项目查询，可通过「查看会话」打开。');
      }
      checkReady();
    }
    const result = id
      ? await rpc.call('thread/resume', { ...settings, threadId: id })
      : await rpc.call('thread/start', { ...settings, ephemeral: !save });
    checkReady();
    const threadId = result.thread?.id;
    const sandbox = result.sandbox;
    if (!threadId || (id && id !== threadId) || !result.cwd || relative(cwd, result.cwd)
        || result.approvalPolicy !== settings.approvalPolicy || result.modelProvider !== 'openai'
        || (autoReview && result.approvalsReviewer !== settings.approvalsReviewer)
        || sandbox?.type !== (limited ? 'readOnly' : 'workspaceWrite')
        || (sandbox.networkAccess ?? false) !== grant.network
        || !sameRoots(sandbox.writableRoots ?? [], grant.roots)
        || (result.runtimeWorkspaceRoots && !sameRoots(result.runtimeWorkspaceRoots, [cwd]))
        || (!limited && (sandbox.excludeTmpdirEnvVar || sandbox.excludeSlashTmp))) {
      throw stop('Codex 会话、沙盒或目录与授权不一致，已停止');
    }
    if ((model && result.model !== model) || (effort && result.reasoningEffort !== effort)) {
      throw stop('Codex 会话未采用指定的模型或思考深度，请刷新可选项后重新分派');
    }
    if (organize) {
      if (settings.projectId && result.thread.projectId !== settings.projectId) {
        notices.push('Codex 未确认项目归属，可通过「查看会话」打开。');
      }
      try {
        await rpc.call('thread/name/set', { threadId, name: title });
      } catch (error) {
        if (!unsupported(error)) throw error;
        notices.push('当前 Codex 接口不支持设置会话名称，保留默认标题。');
      }
      checkReady();
    }

    function active() {
      checkReady();
      const turn = running.get(threadId);
      if (!turn?.turnId) throw Object.assign(new Error('没有可操作的执行轮次'), { safe: true });
      return turn.turnId;
    }
    return {
      id: threadId,
      async run(text, emit, images = []) {
        checkReady();
        if (running.has(threadId)) throw stop('会话仍在执行中');
        for (const notice of notices.splice(0)) emit('status', notice);
        const message = input(text, images);
        const task = { ...Promise.withResolvers(), emit, answer: '' };
        running.set(threadId, task);
        const timer = lab && setTimeout(() => task.reject(stop('会话执行超时')), 90000);
        try {
          rpc.call('turn/start', {
            threadId, input: message, ...grant.turn, ...(model && { model }), ...(effort && { effort }),
          }).catch(task.reject);
          return await task.promise;
        } catch (error) {
          cancel(threadId, task);
          throw error;
        } finally {
          clearTimeout(timer);
          running.delete(threadId);
        }
      },
      async steer(text) {
        await rpc.call('turn/steer', { threadId, expectedTurnId: active(), input: input(text) });
      },
      async interrupt() {
        const turnId = active();
        running.get(threadId).stopping = true;
        await rpc.call('turn/interrupt', { threadId, turnId });
      },
    };
  }

  try {
    const { config, account } = await initialize(rpc, root);
    shell = shellOverrides(port, config.shell_environment_policy);
    const limits = await rpc.call('account/rateLimits/read');
    const info = subscription({ account, config, limits });
    checkReady();
    return {
      name: 'Codex App Server', info, open, close,
      async resume(options) {
        if (typeof options?.id !== 'string' || !options.id.trim()) throw stop('恢复时缺少原会话编号');
        return open(options);
      },
      links: { draft: newChatLink, session: sessionLink },
      async archive(id) { await rpc.call('thread/archive', { threadId: id }); },
    };
  } catch (error) {
    await rpc.close();
    throw error;
  }
}
