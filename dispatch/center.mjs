import { Workshop } from './workshop.mjs';
import { assetWait } from './versions.mjs';
import { breakCycle, dependencies, desired, resourceState, waiting } from './scheduling.mjs';
import { work } from './worker.mjs';
import { area } from './worktrees.mjs';
import { storedPath, runtimePath } from './paths.mjs';
import { channelLabel, engineProfile, legacyChannel, needsEditor, sameChannel } from './engines.mjs';
import { capabilities, providers as defaults } from '../runners/index.mjs';
import { chooseProjectFolder, setupProject } from '../src/project-setup.mjs';
import { busy, defaultStandardsDir, ensure } from './queue.mjs';
import { workspace, conflict, scopes, readOnly, channelRoots, isolatedUE, key, overlap } from './resources.mjs';
import { leasePort, portFree } from './ue-ports.mjs';
import { brief, parseAnswer, validateRequest } from './brief.mjs';
import { prepareGit, finishGit, gitGrant } from './delivery.mjs';
import { deliveryImages } from './attachments.mjs';
import { readCatalog, selectModel } from './models.mjs';
import { checkStandards, listStandards, selectStandards, standardsDirectory } from './standards.mjs';

const clean = (value, length = 4000) => {
  ensure(typeof value === 'string' && value.length <= length && !value.includes('\0'), '参数格式或长度无效', 400);
  return value.trim();
};
const safe = error => error.safe || error.status === 400 ? error.message : '执行器连接异常，请检查执行环境';
const redact = value => String(value).replace(/\b(?:sk-[\w-]{12,}|Bearer\s+\S+|[0-9a-f]{48})\b/gi, '[已隐藏]');

function resources(q, stopped) {
  const state = resourceState(q, stopped);
  return { ...state, lane: q.versions.lane(), dependencies: dependencies(q, state.jobs, state.slots) };
}

function revalidate(job) {
  ensure(workspace(job.cwd) === job.cwd, '工程实际路径已变化，请检查工程设置', 400);
  scopes(job.cwd, job.paths);
  checkStandards(job);
}

// A client may refer only to the delivery offered for this ticket. Resolve
// its private session locally, both at authorization and after queueing.
function previousSession(q, provider, ticket, settings, resumeFrom) {
  if (resumeFrom == null) return '';
  const source = provider?.resume && q.previousDelivery(ticket, settings);
  ensure(source && source.id === resumeFrom, '上次交付的会话已不可用，请重新核对需求或选择新建会话');
  return source.session;
}

export class Center {
  constructor(store, providers = defaults, validators, external = new Map(), builders) {
    this.store = store;
    this.providers = providers;
    this.external = new Map([['mcp', 'MCP'], ...external]);
    this.stopped = new Map();
    this.paused = true;
    this.reason = '调度默认暂停，开启前请检查各项目排队任务';
    this.runners = new Map();
    this.assetRecovery = new Map();
    this.workshop = new Workshop(this, validators, builders);
  }

  start() {
    const interrupted = [];
    this.store.control((q, tx) => {
      q.owner(true);
      q.versions.recover(tx.now);
      // Only consider holds already present at startup. An agent response in
      // the current run must never turn a manual pause into an automatic retry.
      this.assetRecovery.clear();
      for (const job of q.current()) {
        if (job.status === 'held' && job.isolated && job.session && !job.request && !job.exclusive) {
          const file = /^二进制资产须提前申请具体文件，无法按目录提交：(.+)$/.exec(job.reason)?.[1];
          if (file && job.paths.some(dir => key(file).startsWith(key(dir) + '/')) &&
              q.gitState(job.id)?.phase === job.phase && q.versions.get(job.id)?.state === 'editing') {
            this.assetRecovery.set(job.id, { file, updatedAt: job.updatedAt });
          }
        }
        if (!busy.includes(job.status)) continue;
        // release() records a pending request only after the driver has closed.
        // These jobs have no live process. Preserve FIFO order until manual start.
        if (job.status === 'running' && job.dynamic && job.session && job.request &&
            job.sequence > 0 && !job.ue && !job.paths.length && !job.exclusive) continue;
        q.update(job, 'held', '服务曾中断，请先确认原进程已停止，再继续或移交', tx.now);
        if (job.status === 'starting' && job.dynamic && q.pendingGrant(job.id)) interrupted.push(q.job(job.id));
      }
      tx.renew();
    });
    for (const job of interrupted) this.workshop.track(this.releaseUnused(job, true));
    this.timer = setInterval(() => {
      try {
        this.store.control((q, tx) => tx.renew());
        this.pump();
      } catch { this.pause('调度器无法读取队列，请检查数据库'); }
    }, 5000);
    this.timer.unref();
  }

  get defaultProvider() {
    return this.providers.keys().next().value ?? '';
  }

  platforms() {
    return {
      providers: [...this.providers].map(([id, adapter]) => capabilities(id, adapter)),
      external: [...this.external].map(([id, name]) => ({ id, name })),
    };
  }

  settings(q, project) {
    const settings = q.settings(project);
    if (settings) return settings;
    const engine = q.engine(project);
    return {
      cwd: '', engine, engineProfile: engineProfile(engine), provider: this.defaultProvider, model: '', effort: '', mode: 'manual',
      network: true, gitCommit: true, isolated: false, channelRoots: '', standardsDir: defaultStandardsDir,
    };
  }

  pause(reason) {
    this.paused = true;
    this.reason = reason;
  }

  pauseProvider(id, reason) {
    this.stopped.set(id, redact(reason));
    if ([...this.providers.keys()].every(key => this.stopped.has(key))) this.pause(redact(reason));
  }

  // Serialize connection attempts per platform. A slow login or an exhausted
  // account must not block unrelated drivers that have free slots and locks.
  platformWait(id) {
    if (this.stopped.has(id)) return this.stopped.get(id);
    const active = [...this.runners.values()].filter(r => r.job.provider === id);
    if (active.some(r => !r.ready)) return '正在连接执行平台';
    if (active.length >= (this.providers.get(id)?.limit ?? Infinity)) return '执行名额已满';
    return '';
  }

  snapshot(project) {
    return this.store.control((q, tx) => {
      project = tx.project(project);
      const state = resources(q, this.stopped);
      const settings = this.settings(q, project);
      const slots = [...state.slots.values()];
      const deliveries = slots.filter(s => s.project === project && !state.jobs.some(j => j.id === s.job)).map(s => s.job);
      const jobs = state.jobs.filter(j => j.project === project).concat(q.history(project, deliveries))
        .sort((a, b) => b.id - a.id).map(job => {
          const { session, cwd, channelRoots, slotOwner, ...visible } = job;
          const provider = this.providers.get(job.provider);
          const runner = this.runners.get(job.id);
          const interactive = !runner?.pending && !runner?.finalizing;
          const canSync = !!provider?.resume && this.workshop.canSync(q, job);
          const syncConflicts = canSync && q.gitState(job.id)?.syncConflict?.paths || [];
          const pending = job.request || job.status === 'queued' ? waiting(job, state) : null;
          const invalid = state.dependencies.get(job.id)?.filter(id => job.dependsOn.includes(id))
            .map(id => q.versions.invalidPrerequisite(id)).find(Boolean);
          return {
            waitingFor: pending?.waitingFor ?? [],
            assetLocks: state.locks.filter(l => l.ticket === job.ticket || l.ticket === job.repairOf).map(l => l.path),
            ...visible, reason: pending ? invalid || pending.reason || this.platformWait(job.provider) ||
              (job.request ? this.paused ? '调度暂停，资源申请已保存' : '正在分配资源' : '') : job.reason,
            link: session && provider?.link ? provider.link(session) : '',
            canSteer: provider?.steer !== false && job.status === 'running' && interactive && !!runner?.session?.steer,
            canStop: job.status === 'running' && (!!job.request || (provider?.interrupt !== false && interactive && !!runner?.session?.interrupt)),
            canResume: job.status === 'held' && !!provider?.resume && !!session,
            canSync, syncConflicts, canResolve: !!syncConflicts.length && !job.paths.length,
          };
        });
      return {
        project, settings, projectPath: storedPath(settings.cwd), jobs, paused: this.paused, reason: this.reason,
        uncertainWrites: q.uncertainWrites(project), retention: q.versions.retention(project),
        autoIntegration: !!settings.isolated && this.workshop.automatic(settings.cwd),
        defaultProvider: this.defaultProvider,
        providers: this.platforms().providers.map(p => ({ ...p, paused: this.stopped.get(p.id) || '' })),
        active: state.active, limit: state.limit, ueCapacity: state.ueLimit,
        physical: state.physical, laneTicket: state.lane?.ticket ?? null,
        buildTicket: state.jobs.find(j => j.building)?.ticket ?? null,
        assetLocks: state.locks.filter(l => l.project === project && !l.cwd),
        prerequisites: settings.isolated ? q.versions.prerequisites(project) : [],
        agentSlots: slots.map(slot => this.workshop.building === slot.job
          ? { ...slot, stage: 'building' } : slot),
        ueLimit: legacyChannel(settings) ? state.ueLimit : 1,
        ueActive: [state.lane, ...state.occupying.filter(j => j.ue)]
          .filter(item => item && sameChannel({ project, ...settings }, item)).length,
        manual: state.manual.filter(j => j.project === project).map(({ id, title, agent, revision, leaseUntil }) =>
          ({ id, title, agent, ...(leaseUntil === null && { expired: true, revision }) })),
        available: q.available(project, settings, this.providers),
      };
    });
  }

  events(id) {
    return this.store.control(q => ({ events: q.events(id) }));
  }

  async command(path, body) {
    ensure(!this.closing, '服务正在停止');
    if (path === '/api/center/project-folder') return chooseProjectFolder(body.lang);
    if (path === '/api/center/project-setup') {
      return setupProject(this.store, body, this.defaultProvider);
    }
    const { project } = body;
    if (path === '/api/center/release-expired') {
      this.store.releaseExpired(body);
      this.pump();
      return { ok: true };
    }
    if (path === '/api/center/retention') {
      this.store.control((q, tx) => {
        ensure(tx.project(project) === project, '项目编号无效', 400);
        ensure(this.workshop.recycling?.project !== project, '正在回收工作区，请稍后再保存');
        q.versions.saveRetention(project, body);
      });
      this.workshop.nextRecycle = 0;
      this.pump();
      return { ok: true };
    }
    if (path === '/api/center/limits') {
      this.store.control((q, tx) => {
        ensure(tx.project(project) === project, '项目编号无效', 400);
        q.saveLimits(body);
      });
      this.pump();
      return { ok: true };
    }
    if (path.startsWith('/api/center/work/')) return this.workshop.command(path, body);
    const handoff = path.match(/^\/api\/center\/jobs\/([1-9]\d*)\/handoff$/);
    let { controlRevision } = body;
    if (handoff) {
      const held = this.store.control(q => q.job(Number(handoff[1])));
      controlRevision ??= held.controlRevision;
      if (held.status === 'held' && held.project === project && held.mcpPort)
        ensure(await portFree(held.mcpPort), 'UE MCP 端口仍在使用，请先关闭对应编辑器');
    }
    const dispatch = path === '/api/center/dispatch';
    let before, selection, root, platform;
    const checkSettings = (q, tx) => {
      ensure(tx.project(project) === project, '项目编号无效', 400);
      const expected = this.settings(q, project);
      for (const settings of [body.settings, before]) {
        if (settings === undefined) continue;
        const received = { isolated: false, standardsDir: defaultStandardsDir, engine: 'auto', engineProfile: 'auto', ...settings };
        ensure(Object.keys(expected).every(k => received[k] === expected[k]), '工程配置已更新，请核对后重新操作');
      }
      return expected;
    };
    if (path === '/api/center/standards') {
      const config = this.store.control(checkSettings);
      const cwd = clean(body.cwd ?? config.cwd);
      if (!cwd) return { standards: [], warning: '' };
      return listStandards(workspace(runtimePath(cwd)), body.standardsDir ?? config.standardsDir);
    }
    if (dispatch || path === '/api/center/settings' || path === '/api/center/catalog') {
      // External calls must not hold a SQLite transaction. Check for concurrent edits again below.
      before = this.store.control((q, tx) => {
        const settings = checkSettings(q, tx);
        if (dispatch) {
          ensure(settings.cwd, '请先设置工程目录和平台');
          const ticket = tx.detail(body.ticket);
          ensure(ticket.project === project && ticket.status === 'open' && ticket.revision === body.revision, '需求已变化，请刷新');
          ensure(!this.external.has(ticket.provider) && !ticket.provider.startsWith('mcp.'), '外部需求请通过 MCP 接单', 400);
          // Project settings remember model preferences only. Never infer a
          // ticket's agent from the last provider used to edit those settings.
          platform = body.provider === undefined ? ticket.provider || this.defaultProvider : body.provider;
        } else platform = body.provider === undefined ? settings.provider : body.provider;
        ensure(this.providers.has(platform), '执行平台无效', 400);
        return settings;
      });
      const cwd = dispatch ? before.cwd : clean(body.cwd ?? before.cwd);
      root = cwd ? workspace(runtimePath(cwd)) : '';
      if (path === '/api/center/settings' && (body.isolated ?? before.isolated)) {
        ensure(root && (body.gitCommit ?? before.gitCommit), '独立工作区需要启用 Git 代提交', 400);
        await work('inspect', { cwd: root });
      }
      const saving = path === '/api/center/settings';
      const same = before.provider === platform;
      if (saving && body.keepModel === true) {
        ensure(same, '执行平台无效', 400);
        selection = { model: before.model, effort: before.effort };
      } else if (saving && (body.model === '' || body.model === undefined) &&
          (body.effort === '' || body.effort === undefined)) {
        // A project or MCP client can work without a local managed driver login.
        selection = { model: '', effort: '' };
      } else {
        const catalog = await readCatalog(this.providers.get(platform), root);
        if (!saving && !dispatch) return catalog;
        selection = selectModel(catalog, dispatch ? {
          model: body.model === undefined ? (same ? before.model : '') : body.model,
          effort: body.effort === undefined ? (same ? before.effort : '') : body.effort,
        } : body, dispatch);
      }
      ensure(!this.closing, '服务正在停止');
      if (dispatch && body.resolved !== undefined) {
        ensure(body.resolved?.model === selection.model && body.resolved?.effort === selection.effort,
          '平台的模型或思考深度已变化，请重新打开分派窗口确认');
      }
    }
    const pending = this.store.control((q, tx) => {
      const config = checkSettings(q, tx);
      switch (path) {
        case '/api/center/settings': {
          const { mode, provider = platform } = body;
          ensure(this.providers.has(provider) && ['manual', 'hybrid'].includes(mode), '执行平台或模式无效', 400);
          const cwd = workspace(runtimePath(clean(body.cwd)));
          ensure(cwd === root, '工程实际路径已变化，请重新选择');
          const hasManual = q.manual().some(j => j.project === project);
          if (hasManual) ensure(config.cwd === cwd, '已有手动任务，请在交付或释放后绑定工程目录');
          const { network = config.network, gitCommit = config.gitCommit, isolated = config.isolated } = body;
          ensure(typeof isolated === 'boolean', '工作区模式无效', 400);
          ensure(!this.workshop.active(project), '正在处理人工变更，请稍后修改工程设置');
          ensure(this.workshop.cleaning?.project !== project || (isolated && config.cwd === cwd &&
            config.engineProfile === engineProfile(body.engine ?? before.engine, cwd)),
            '正在清理已验收工作区的缓存，请稍后切换工程或工作区模式');
          if (isolated) ensure(!hasManual, '请先结束该工程的手动接单');
          ensure(typeof network === 'boolean' && typeof gitCommit === 'boolean', '执行权限格式无效', 400);
          const roots = channelRoots(cwd, body.channelRoots ?? (config.cwd === cwd ? config.channelRoots : ''));
          const standardsDir = standardsDirectory(cwd, body.standardsDir ?? before.standardsDir);
          q.save(project, { cwd, mode, provider, engine: body.engine ?? config.engine, ...selection,
            network, gitCommit, isolated, standardsDir, channelRoots: roots.join('\n') },
            { old: config.cwd ? config : null, hasManual });
          break;
        }
        case '/api/center/dispatch': {
          ensure(config.cwd, '请先设置工程目录和平台');
          ensure(!q.fileWrites.has(project), '正在整理人工改动，请稍后重新分派');
          const { kind, resumeFrom, editor = body.ue, dynamic = body.paths === undefined && editor === undefined } = body;
          ensure(body.ue === undefined || editor === body.ue, '资源模式与范围不匹配', 400);
          ensure(body.session === undefined && body.sessionId === undefined &&
            (resumeFrom == null || (Number.isSafeInteger(resumeFrom) && resumeFrom > 0)),
            '请选择上次交付记录或新建会话', 400);
          ensure(kind === 'once' || (kind === 'auto' && config.mode === 'hybrid'), '当前模式不支持此派发方式', 400);
          const provider = this.providers.get(platform);
          ensure(typeof dynamic === 'boolean' && (!dynamic || (provider?.phases && provider.resume)), '此平台不支持动态申请资源', 400);
          ensure(dynamic ? editor == null && body.paths == null : typeof editor === 'boolean', '资源模式与范围不匹配', 400);
          const row = tx.detail(body.ticket);
          ensure(row.project === project && row.status === 'open' && row.revision === body.revision, '需求已变化，请刷新');
          ensure(root === config.cwd && workspace(config.cwd) === root, '工程实际路径已变化，请检查工程设置');
          previousSession(q, provider, row.id, { ...config, provider: platform }, resumeFrom);
          const paths = scopes(root, dynamic ? [] : body.paths);
          if (config.isolated) {
            ensure(!paths.some(p => /(^|\/)\.(git|codex|agents)(\/|$)/i.test(p)), '不能申请版本元数据写入权限', 400);
          }
          const standards = selectStandards(config, body.standards);
          // Shared UE projects retain their existing explicit full-job grant.
          const autoLock = config.isolated || !legacyChannel(config);
          const ue = !dynamic && (editor || (autoLock && needsEditor(paths, config.engineProfile)));
          ensure(!ue || !config.channelRoots || provider.extraRoots !== false, '执行平台不支持附加目录', 400);
          q.enqueue(row, { ...config, ...selection, provider: platform, assignProvider: body.provider !== undefined,
            kind, dynamic, ue, paths, standards, resumeFrom, dependsOn: body.dependsOn }, tx.now);
          break;
        }
        case '/api/center/pause':
          this.pause('已手动暂停派发，运行中的任务不受影响');
          break;
        case '/api/center/release-write': {
          ensure(Number.isSafeInteger(body.id) && body.confirmed === true, '请确认原写入进程已停止', 400);
          const released = q.db.prepare('DELETE FROM external_writes WHERE project=? AND id=? AND uncertain=1')
            .run(project, body.id);
          ensure(released.changes, '写入状态已变化，请刷新');
          break;
        }
        case '/api/center/start':
          this.stopped.clear();
          this.paused = false;
          this.reason = '';
          break;
        default: {
          const match = path.match(/^\/api\/center\/jobs\/([1-9]\d*)\/(cancel|steer|stop|resume|sync-resume|resolve-sync|handoff)$/);
          ensure(match, '找不到操作', 404);
          const job = q.job(Number(match[1]));
          ensure(job.project === project, '任务不属于当前项目', 403);
          // A resume can reuse the same job, session and phase. Lease renewals and comments are unrelated.
          ensure(controlRevision === undefined || job.controlRevision === controlRevision, '任务状态已变化，请刷新');
          return this.action(q, tx, job, match[2], clean(body.text ?? ''), body.updatedAt);
        }
      }
    });
    if (pending?.control) await this.intervene(pending);
    if (pending?.launch) this.launch(pending.launch, pending.text);
    this.pump();
    return { ok: true };
  }

  action(q, tx, job, action, text, updatedAt) {
    if (action === 'stop' && updatedAt !== undefined)
      ensure(job.request && job.updatedAt === updatedAt, '申请已变化，请刷新后核对');
    if (action === 'cancel') {
      ensure(job.status === 'queued', '只能取消排队任务');
      q.update(job, 'canceled', '已取消排队', tx.now);
    } else if (action === 'handoff') {
      ensure(job.status === 'held', '请先停止任务并确认已停止');
      const v = job.slotOwner && q.versions.get(job.id);
      const linked = v && (v.parent || v.repair || q.versions.failedBuild(job.ticket));
      const note = '本轮已移交，请先在「工程与版本」处理关联交付';
      tx.finish(job, linked ? note : '已人工移交，保留执行记录。继续开发前请重新领取需求。');
      q.release(job, tx.now);
      q.update(job, 'handed', linked ? note : '已释放资源，继续开发前请手动接单', tx.now);
      this.pause(linked ? note : '已暂停派发，移交的需求请先手动接单，再开启调度');
    } else if (['resume', 'sync-resume', 'resolve-sync'].includes(action)) {
      ensure(job.status === 'held' && job.session && this.providers.get(job.provider)?.resume, '无法恢复该会话');
      const resolveSync = action === 'resolve-sync';
      const manualSync = resolveSync || action === 'sync-resume';
      if (manualSync) {
        ensure(job.updatedAt === updatedAt && this.workshop.canSync(q, job), '同步条件已变化，请刷新后核对工作区');
        ensure(!this.workshop.active(job.project) && q.versions.lane()?.project !== job.project,
          '请等待当前工程验证或写入结束再同步');
      }
      ensure(!this.paused, '请先开启调度');
      const reason = this.platformWait(job.provider);
      ensure(!reason, reason);
      const state = resources(q, this.stopped);
      ensure(state.available(job) && this.runners.size < state.limit, '并发名额已满，请稍后继续');
      ensure(!this.workshop.active(job.project), '工程正在写入，请稍后重试');
      ensure(!q.fileWrites.has(job.project), '请等人工变更完成');
      if (resolveSync) {
        const paths = q.gitState(job.id)?.syncConflict?.paths;
        ensure(!job.paths.length && paths?.length, '工作区没有待协调的文本冲突');
        const grant = { ...job, paths };
        ensure(!state.occupying.some(j => j.id !== job.id && conflict(grant, j)) &&
          !assetWait(grant, state.locks), '冲突文件正在被占用，请稍后再协调');
        q.db.prepare('UPDATE jobs SET paths=? WHERE id=?').run(JSON.stringify(paths), job.id);
        job = grant;
      }
      revalidate(job);
      q.update(job, 'starting', manualSync ? '正在安全同步工作区' : '准备恢复原会话', tx.now);
      if (text) q.log(job.id, 'steer', redact(text), tx.now);
      return { launch: { ...q.job(job.id), manualSync, resolveSync }, text };
    } else if (action === 'stop' && job.request) {
      const reason = job.isolated ? '已撤回申请，已修改的资产仍保留'
        : q.gitState(job.id)?.pending?.length || job.continuing?.length ? '已撤回申请，未交付的共享文件仍保留' : '已撤回申请，当前未占用资源';
      q.update(job, 'held', reason, tx.now);
    } else {
      const runner = this.runners.get(job.id);
      ensure(job.status === 'running' && runner?.session && !runner.pending && !runner.finalizing, '当前没有可介入的轮次');
      if (action === 'stop') {
        ensure(this.providers.get(job.provider)?.interrupt !== false && runner.session.interrupt, '此平台不支持中断');
        q.update(job, 'stopping', '等待执行器确认停止', tx.now);
      } else ensure(this.providers.get(job.provider)?.steer !== false && runner.session.steer && text, '此平台不支持追加或内容为空', 400);
      return { control: action, runner, text };
    }
  }

  async intervene({ runner, control, text }) {
    runner.pending = true;
    try {
      if (control === 'stop') {
        runner.interrupted = true;
        this.watchStop(runner);
        await runner.session.interrupt();
      } else {
        await runner.session.steer(text);
        this.write(runner, 'steer', text);
      }
    } catch (error) {
      if (error.pause && this.currentRunner(runner)) this.pauseProvider(runner.job.provider, safe(error));
      ensure(false, error.safe ? error.message : '介入请求未确认，请刷新执行记录');
    } finally { runner.pending = false; }
  }

  wake() {
    try { this.pump(); } catch { this.pause('队列异常，已暂停派发'); }
  }

  pump() {
    if (this.paused || this.closing) return;
    this.workshop.pump();
    // Fill at most one connecting slot per platform, respecting shared locks.
    while (!this.paused && !this.closing) {
      const next = this.nextJob();
      if (!next) break;
      this.launch(next.job, '', next.phase);
    }
  }

  nextJob() {
    return this.store.control((q, tx) => {
      let state = resources(q, this.stopped);
      if (breakCycle(q, state.jobs, state.locks, tx.now)) state = resources(q, this.stopped);
      // At full logical capacity a continuation or repair may own a slot.
      if (state.physical >= state.limit || this.runners.size >= state.limit) return;
      // The operator must first enable dispatch. Reuse the original session
      // exactly once, with the normal workspace audit before driver creation.
      for (const job of state.jobs) {
        const recovery = this.assetRecovery.get(job.id);
        if (!recovery || job.status !== 'held' || job.updatedAt !== recovery.updatedAt ||
            this.runners.has(job.id) || !this.providers.get(job.provider)?.resume ||
            this.platformWait(job.provider) || state.writing.has(job.project) || this.workshop.active(job.project) ||
            !state.available(job)) continue;
        this.assetRecovery.delete(job.id);
        try { revalidate(job); }
        catch (error) {
          if (!error.status) throw error;
          q.update(job, 'held', error.message, tx.now);
          continue;
        }
        const conflict = assetWait(job, state.locks);
        if (conflict) {
          q.update(job, 'held', conflict, tx.now);
          continue;
        }
        q.update(job, 'starting', '准备恢复原会话', tx.now);
        return { job: { ...q.job(job.id), recoverAsset: recovery.file } };
      }
      const pending = state.jobs.filter(j => j.request).sort((a, b) => a.sequence - b.sequence);
      for (const job of pending) {
        if (this.runners.has(job.id) || this.platformWait(job.provider) || waiting(job, state).reason) continue;
        try { revalidate(desired(job)); }
        catch (error) {
          if (!error.status) throw error;
          q.update(job, 'held', error.message, tx.now);
          continue;
        }
        const syncGrant = q.grant(job, tx.now);
        return { job: { ...q.job(job.id), syncGrant }, phase: true };
      }
      for (const job of state.jobs) {
        if (job.status !== 'queued' || this.platformWait(job.provider) || waiting(job, state).reason) continue;
        try {
          revalidate(job);
          tx.take(job);
        } catch (error) {
          if (!error.status) throw error;
          q.update(job, 'failed', error.message, tx.now);
          continue;
        }
        q.update(job, 'starting', '正在连接执行平台', tx.now);
        return { job: q.job(job.id), phase: false };
      }
    });
  }

  launch(job, text, phase = false) {
    const runner = { job, phase };
    this.runners.set(job.id, runner);
    runner.done = this.execute(runner, text).catch(() => {
      this.pause('任务状态保存失败，暂停派发并保留占用，请检查数据库');
    }).finally(() => {
      // A held job may already have resumed in a new runner under the same id.
      if (this.runners.get(job.id) === runner) this.runners.delete(job.id);
      this.wake();
    });
  }

  currentRunner(runner) {
    return !runner.finalizing && this.runners.get(runner.job.id) === runner;
  }

  write(runner, kind, text) {
    if (!this.currentRunner(runner)) return;
    const { id } = runner.job;
    text = redact(text);
    const summary = kind === 'message' && parseAnswer(text);
    if (summary?.status === 'resources') return;
    this.store.control((q, tx) => {
      if (summary) {
        q.log(id, summary.status === 'blocked' ? 'error' : 'result', summary.result, tx.now);
        q.log(id, 'verification', summary.verification, tx.now);
      } else q.log(id, kind, text, tx.now);
    });
  }

  watchStop(runner) {
    if (runner.stopTimer) return;
    runner.stopTimer = setTimeout(() => {
      runner.abort?.(new Error('stop timeout'));
    }, 15000);
  }

  // A launching phase has not reached session.run yet. Re-read the receipt
  // after workspace sync, which may have advanced the base and its stamps.
  async releaseUnused(job, interrupted = false) {
    const { grant, task, last } = this.store.control(q => ({
      grant: q.pendingGrant(job.id), task: q.versions.get(job.id)?.task, last: q.gitState(job.id),
    }));
    if (!grant || !task || (job.mcpPort && !await portFree(job.mcpPort))) return;
    const clean = await work('cleanReservations', { job, task, last }).catch(() => []);
    this.store.control((q, tx) => {
      const current = q.job(job.id);
      if (current.updatedAt !== job.updatedAt || current.phase !== job.phase) return;
      q.releaseSyncReservations(current, grant, tx.now, clean, interrupted);
      if (interrupted && current.status === 'held' && clean.length === grant.acquired.length &&
          !grant.acquired.some(a => q.versions.lockOwner(job.project, a.path) === job.ticket)) {
        q.release(current, tx.now);
        q.update(current, 'held', '启动中断，已核实本轮预留，等待恢复原会话', tx.now);
      }
    });
  }

  async execute(runner, text) {
    const { job } = runner;
    const provider = this.providers.get(job.provider);
    let result, reason, request, gitState, isolatedFinish, cwd, failed = false;
    let images = [], inAdapter = false;
    const enabled = () => ensure(!this.paused && !this.stopped.has(job.provider), '派发已暂停');
    try {
      revalidate(job);
      enabled();
      ensure(typeof provider?.create === 'function', '执行平台无效', 400);
      ensure(!job.dynamic || (provider?.phases && provider.resume), '当前执行器不再支持分阶段工作', 400);
      const { config, thread } = this.store.control(q => {
        const config = q.settings(job.project);
        const thread = job.session || previousSession(q, provider, job.ticket, { ...config, provider: job.provider }, job.resumeFrom);
        ensure(!thread || provider.resume, '无法恢复该会话');
        ensure(!job.ue || !config.channelRoots || provider.extraRoots !== false, '执行平台不支持附加目录', 400);
        return { config, thread };
      });
      const isolated = job.isolated && await this.workshop.open(job);
      cwd = isolated ? isolated.task.path : job.cwd;
      gitState = isolated ? isolated.git : prepareGit(this.store, job, config.gitCommit);
      if (gitState?.resolving) text = [
        '本轮仅协调以下工作区文本冲突：' + gitState.resolving.join('、'),
        '保留双方需求成果，解决所有 Git 冲突标记后再申请其他资源或交付。无法协调时请报告阻塞。', text,
      ].filter(Boolean).join('\n');
      if (job.waitCycle.length) text = [
        '本轮只读。资产循环等待 #' + job.waitCycle.join(' → #') + '，刚才的资源申请已撤回。',
        '请核对 grant.git.pending。缩小申请范围，或在已有成果独立满足验收时先交付。不要重复互锁申请或丢弃修改，无法拆分请报告阻塞。', text,
      ].filter(Boolean).join('\n');
      const access = { git: gitGrant(job, gitState), network: config.network, port: this.port };
      if (isolated) {
        access.workspace = { isolated: true, path: cwd, branch: isolated.task.name,
          base: isolated.task.head, refreshedFrom: isolated.task.refreshedFrom, repair: isolated.repair };
        if (job.ue && isolatedUE(job)) {
          job.mcpPort = await leasePort(this.store, job);
          access.mcpPort = job.mcpPort;
          access.mcpUrl = 'http://127.0.0.1:' + job.mcpPort + '/mcp';
          access.buildSlot = job.legacyBuild ? 'reserved' : 'questboard_build_slot';
        }
        ensure(!this.closing && !this.paused, '服务已停止或暂停');
      }
      const log = value => this.write(runner, 'tool', value);
      const { prompt, tools, fetched } = brief(this.store, job, text, log, access, () => this.currentRunner(runner));
      enabled();
      inAdapter = true;
      const driver = runner.driver = await provider.create({ cwd, model: job.model, effort: job.effort,
        ...(job.mcpPort && { mcpPort: job.mcpPort }),
        ...(provider.nativeTools && { fetched }),
        tools: provider.images === false ? tools.filter(t => t.name !== 'questboard_image') : tools });
      if (typeof driver?.close !== 'function' || typeof driver[thread ? 'resume' : 'open'] !== 'function')
        throw new Error('Invalid managed driver');
      inAdapter = false;
      enabled();
      const policy = {
        cwd, readOnly: readOnly(job), permissions: {
          network: access.network,
          writableRoots: job.ue && !readOnly(job) ? channelRoots(job.cwd, config.channelRoots) : [],
        },
      };
      if (provider.nativeTools) Object.assign(access, { nativeTools: true, cwd, writableRoots: policy.permissions.writableRoots });
      if (isolated) {
        const dir = area(job.cwd, this.store.control(q => q.versions.mode(job.project)));
        ensure(!policy.permissions.writableRoots.some(p => overlap(key(p), key(dir))),
          '附加缓存目录不能与隔离工作区重叠', 400);
      }
      inAdapter = true;
      const session = runner.session = thread
        ? await driver.resume({ ...policy, id: thread })
        : await driver.open({
          ...policy, save: true,
          title: redact(`#${String(job.ticket).padStart(3, '0')} ${job.title}`)
            .replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, ' ').trim(),
        });
      if (typeof session?.run !== 'function') throw new Error('Invalid session');
      inAdapter = false;
      ensure(typeof session.id === 'string' && session.id.trim() && (!thread || thread === session.id), '执行器返回的会话与授权不一致', 400);
      enabled();
      revalidate(job);
      this.store.control((q, tx) => {
        q.update(job, 'running', '', tx.now, session.id);
        if (driver.info && !runner.phase) q.log(job.id, 'status', redact(driver.info), tx.now);
        if (job.dynamic && !job.phase) q.log(job.id, 'resource', '只读分析，不占写入范围和 ' + channelLabel(job), tx.now);
      });
      runner.ready = true;
      runner.deadline = setTimeout(() => {
        runner.interrupted = true;
        this.watchStop(runner);
        if (provider.interrupt !== false) Promise.resolve().then(() => session.interrupt?.()).catch(() => {});
      }, 2 * 60 * 60 * 1000);
      const timeout = new Promise((_, reject) => { runner.abort = reject; });
      inAdapter = true;
      const execution = session.run(prompt, (kind, value) => {
        if (['message','start','tool','status','error'].includes(kind)) this.write(runner, kind, value);
      });
      // Scheduler/storage faults affect shared state, adapter failures do not.
      this.wake();
      const response = await Promise.race([execution, timeout]);
      if (runner.interrupted || response.status === 'interrupted') {
        reason = '执行已中断，资源仍保留';
      } else if (response.status === 'completed') {
        inAdapter = false;
        const answer = parseAnswer(redact(response.answer));
        if (!fetched() && answer?.status !== 'blocked') {
          reason = '本轮未读取当前工单和授权，已暂停。请检查平台读取工具后继续。';
        } else if (job.dynamic && answer?.status === 'resources') {
          const next = validateRequest(job, answer);
          ensure(!next.ue || !config.channelRoots || provider.extraRoots !== false, '执行平台不支持附加目录', 400);
          request = next;
        } else if (answer?.status === 'review') result = answer;
        else if (answer?.status === 'blocked') reason = answer.result.slice(0, 480);
        else reason = '缺少有效的完成说明与验证结果，请核对记录后继续';
      } else throw new Error();
    } catch (error) {
      reason = this.closing ? '服务停止，需检查任务后再继续'
        : this.paused && !runner.ready ? '启动时派发已暂停，未发起执行' : redact(safe(error));
      failed = !runner.ready && !job.session;
      if (failed && job.resumeFrom) reason = '未能继续上次会话。' + reason + '。请检查后重试或选择新建会话。';
      if (!this.closing) {
        if (error.pause || inAdapter) this.pauseProvider(job.provider, reason);
        else if (!error.status) this.pause(reason);
      }
    } finally {
      // After a turn returns, finish closing the driver and recording the
      // exact commit atomically from the operator's point of view. A late
      // interruption must not strand a frozen commit outside the ledger.
      runner.finalizing = true;
      clearTimeout(runner.deadline);
      clearTimeout(runner.stopTimer);
      try { await runner.driver?.close(); }
      catch {
        this.pause('无法确认执行器已关闭，请检查原进程');
        runner.unconfirmed = true;
        reason = this.reason;
        failed = false;
      }
    }
    if (!runner.ready && job.mcpPort && !await portFree(job.mcpPort)) {
      runner.unconfirmed = true;
      failed = false;
      reason = 'UE MCP 端口仍在使用，请先关闭对应编辑器';
    }
    if (!runner.ready && job.syncGrant && !runner.unconfirmed) {
      await this.releaseUnused(this.store.control(q => q.job(job.id)));
    }
    // Never give another job the address of an editor that is still alive.
    if (job.mcpPort && !reason && !runner.interrupted) {
      if (!await portFree(job.mcpPort)) reason = 'UE MCP 端口仍在使用，请先关闭对应编辑器';
      else if (!job.legacyBuild && this.store.control(q => q.job(job.id).building)) reason = '编译通道尚未释放，请确认编译结束后释放';
    }
    // Validate the whole attachment set before committing any files or
    // releasing the grant. The bytes stay out of the Git worker and job log.
    if (!runner.interrupted && !reason && !request && result?.status === 'review') {
      try { images = await deliveryImages(cwd, result.images); }
      catch (error) { reason = error.status ? error.message : '无法读取交付图片，请核对后继续'; }
    }
    if (job.isolated && !runner.interrupted && !reason && (request || result?.status === 'review')) {
      try {
        isolatedFinish = await this.workshop.finish(job, request ? null : result, gitState);
      } catch (error) {
        reason = error.safe || error.status ? error.message : '无法核对隔离版本，已保留现场';
      }
    }
    this.store.control((q, tx) => {
      const current = q.job(job.id);
      if (runner.interrupted && !reason) reason = '已请求停止，需检查最后结果';
      if (!reason && (request || result?.status === 'review')) {
        try {
          if (job.isolated) this.workshop.record(q, tx, current, request ? null : result, isolatedFinish);
          const id = !job.isolated && finishGit(q, current, gitState, request ? null : result);
          if (id) {
            q.log(current.id, 'status', 'Git 已提交 ' + id, tx.now);
            result.result = result.result.slice(0, 19940) + '\nGit ' + id;
          }
        } catch (error) {
          reason = error.safe || error.status ? error.message : '无法核对 Git 改动，已保留资源';
        }
      }
      if (!reason && request) {
        q.release(current, tx.now, request);
      } else if (!reason && result?.status === 'review') {
        q.release(current, tx.now);
        tx.finish(current, result.result, result.verification, images);
        if (images.length) q.log(current.id, 'status', '已保存 ' + images.length + ' 张交付图片，可在需求详情中查看', tx.now);
        q.update(current, 'review', '已提交至待验收', tx.now);
      } else {
        if (!runner.ready && !runner.unconfirmed && (runner.phase || (job.resolveSync && !gitState))) q.release(current, tx.now);
        if (failed) tx.finish(current, reason);
        q.update(current, failed ? 'failed' : 'held', reason || '等待人工检查', tx.now);
      }
    });
  }

  async close() {
    clearInterval(this.timer);
    this.closing = true;
    this.pause('服务正在停止');
    await Promise.all([...this.runners.values()].map(async runner => {
      if (runner.ready && !runner.finalizing) {
        runner.interrupted = true;
        runner.abort?.(new Error('shutdown'));
      }
      await runner.done;
    }));
    await this.workshop.close();
    this.store.control(q => q.owner(false));
  }
}
