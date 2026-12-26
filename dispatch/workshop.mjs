import { agent, ensure } from './queue.mjs';
import { channelConflict, key, overlap, readOnly } from './resources.mjs';
import { resourceState, waiting } from './scheduling.mjs';
import { refuse } from './git.mjs';
import { channelLabel, legacyChannel, sameChannel } from './engines.mjs';
import { work } from './worker.mjs';
import { area } from './worktrees.mjs';
import { requestRepair, snapshotDelivery } from './repair.mjs';
import { needsMainBuild } from './main-build.mjs';
import { validateBuild } from './validator.mjs';
import { assetWait, busyVersions } from './versions.mjs';
import { LocalChanges } from './monitor.mjs';
import { history, pinOrRetry, recycleNext, reverseDelivery, recordOperation } from './history.mjs';

const errorText = e => e?.status || e?.safe ? e.message : '无法确认版本状态，请保留工作区并检查仓库';
const versionPath = '/api/center/work/';
const text = (value, max) => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  ensure(trimmed && value.length <= max && !value.includes('\0'), '请填写有效的操作人和说明', 400);
  return trimmed;
};

function receipt(q, tx, v, message, touch = true) {
  // The job's updatedAt is the timestamp of the original submit event.
  q.db.prepare("INSERT INTO job_log(job,time,kind,text) VALUES(?,?,'status',?)").run(v.job, tx.now, message);
  if (touch) q.touch(v.ticket);
}

function acceptedWorkspace(q, v) {
  if (!v?.task || !legacyChannel(v) || v.retiredAt || v.cacheCleanup?.state !== 'pending' ||
      !['merged', 'empty'].includes(v.state) || q.versions.attached(v.task.path) ||
      q.versions.mode(v.project) !== v.space) return false;
  const config = q.settings(v.project);
  if (config?.cwd !== v.cwd || !legacyChannel(config)) return false;
  const ticket = q.db.prepare('SELECT status,agent FROM tickets WHERE id=?').get(v.ticket);
  if (ticket?.status !== 'done') return false;
  const job = q.job(v.job);
  if (job.ticket !== v.ticket || job.project !== v.project || job.cwd !== v.cwd ||
      ticket.agent !== agent(job) || q.reviewEvents(job).at(-1)?.status !== 'done') return false;
  // A return before the merge can reuse the first job's checkout.
  const first = Number(v.task.name?.split('/').at(-1));
  if (!Number.isSafeInteger(first) || first < 1 || first > v.job) return false;
  const owner = q.versions.get(first);
  return owner?.ticket === v.ticket && owner.space === v.space && owner.cwd === v.cwd &&
    owner.task?.name === v.task.name && owner.task.path === v.task.path &&
    (first === v.job || owner.state === 'superseded');
}

// Keep the retry deadline and counts on this delivery, independent of Git retries.
// A later attempt always rescans the workspace and checks acceptance again.
export function cacheOutcome(previous, result, now) {
  const files = (previous.files ?? 0) + (result.files ?? 0);
  const pdbFiles = (previous.pdbFiles ?? 0) + (result.pdbFiles ?? 0);
  const bytes = (previous.bytes ?? 0) + (result.bytes ?? 0);
  const retries = previous.retries ?? 0;
  const delay = result.retryable && [5, 15, 45][retries];
  const outcome = { requestedAt: previous.requestedAt, files, bytes, retries };
  if (pdbFiles) outcome.pdbFiles = pdbFiles;
  if (result.reason) {
    outcome.reason = result.reason;
    outcome.lastFailure = { time: now, reason: result.reason };
  } else if (previous.lastFailure) outcome.lastFailure = previous.lastFailure;
  if (delay) {
    return { ...outcome, state: 'pending', retries: retries + 1, retryAt: now + delay * 1000,
      message: `缓存清理将在 ${delay} 秒后重试（${retries + 1}/3）。${result.reason}` };
  }
  const amount = bytes >= 2 ** 30 ? (bytes / 2 ** 30).toFixed(2) + ' GiB'
    : bytes >= 2 ** 20 ? (bytes / 2 ** 20).toFixed(1) + ' MiB' : bytes + ' 字节';
  const note = pdbFiles ? '已清理 ' + files + ' 个文件，其中 ' + pdbFiles + ' 个 .pdb，合计 ' + amount
    : files ? '已清理 ' + files + ' 个缓存文件，合计 ' + amount : '未发现可自动清理的编译缓存';
  const state = result.state === 'done' ? 'done' : files ? 'partial' : 'skipped';
  const reason = result.retryable ? '缓存清理重试已用尽。' + result.reason : result.reason;
  const message = state === 'skipped' ? '已跳过缓存清理。' + reason :
    state === 'partial' ? note + '。其余文件已保留。' + reason : note;
  return { ...outcome, state, message, finishedAt: now };
}

function cacheReceipt(q, tx, v, result) {
  const cacheCleanup = cacheOutcome(v.cacheCleanup, result, tx.now);
  q.versions.edit(v, v.state, { cacheCleanup }, tx.now);
  // Keep the ticket revision and the delivery's timestamp stable for rework.
  receipt(q, tx, v, cacheCleanup.message, false);
}

// Persist backoff in the delivery, not in a timer holding the editor lane.
// Keep approval only for a publish retry against the exact same target.
function recoverGit(q, tx, v, error) {
  if (v.interrupted || v.manualOnly || !['retry', 'retarget'].includes(error.recovery)) return false;
  const moved = error.recovery === 'retarget';
  const attempt = (v.gitAttempts ?? 0) + 1;
  const delay = [5, 15, 45][attempt - 1];
  if (!delay) return false;
  const publish = !moved && v.state === 'publishing';
  const reason = errorText(error) + '。' + delay + ' 秒后自动' +
    (publish ? '重试合入' : '重新组合并验证') + '（' + attempt + '/3）';
  q.versions.edit(v, publish ? 'passed' : 'waiting', {
    ...(publish ? {} : { plan: null, evidence: null, scopeReview: null, verifyPath: null }),
    gitAttempts: attempt, retryAt: tx.now + delay * 1000, reason,
  }, tx.now);
  receipt(q, tx, v, reason);
  return true;
}

// Keep the frozen tip and locks. A restored input needs a new candidate,
// never an old approval. Branch and ancestry errors still need operator review.
function waitForInputs(q, tx, v, error) {
  if (error.recovery !== 'awaitDependency' || v.plan?.externalHead || (v.interrupted && v.state === 'publishing')) return false;
  const reason = '等待前置需求恢复后重新组合 · #' + v.dependsOn.join('、#');
  // Keep the original interval in case Git was advanced outside the board.
  q.versions.edit(v, 'blocked', { awaitingInputs: true, reason, evidence: null,
    scopeReview: null, verifyPath: null, interrupted: false, gitBlocked: false }, tx.now);
  receipt(q, tx, v, reason);
  return true;
}

function failureReason(v, error) {
  return errorText(error) + (error.recovery && v.gitAttempts >= 3 ? '。已自动重试 3 次，请检查后重试' : '');
}

// A known advance through this board invalidates pending combinations. Keep
// the old receipt in the job log, but never carry approval across targets.
// An active verifier stays mounted until its owner confirms it has stopped.
const legacyStatus = 'Git status 失败，请检查身份配置、文件权限和仓库状态';
function retarget(q, tx, project, head, onlyJob) {
  for (const v of q.versions.list(project)) {
    if (onlyJob && v.job !== onlyJob) continue;
    const recoverable = v.state === 'blocked' && (v.gitBlocked ||
      v.reason === legacyStatus);
    if ((!recoverable && !['preparing', 'ready', 'attention', 'passed'].includes(v.state)) ||
        v.plan?.target === head || v.interrupted || v.plan?.externalHead) continue;
    const reason = '主线已更新，等待重新组合并验证 ' + head;
    // A producer commit can resolve a dirty checkout. A new combination has
    // its own checks. Respect explicit releases and interrupted operations.
    const manualOnly = !!(v.operation || (v.manualOnly && v.state !== 'passed'));
    q.versions.edit(v, 'waiting', { plan: null, evidence: null, verifyPath: null, scopeReview: null, gitAttempts: 0, retryAt: null, gitBlocked: false, manualOnly, reason }, tx.now);
    receipt(q, tx, v, reason);
  }
}

function locks(q, project) {
  const occupied = q.current().filter(j => j.project === project && !j.request && j.status !== 'queued' && !readOnly(j));
  const held = occupied.flatMap(j => (j.exclusive ? [''] : j.paths).map(path => ({ path, ticket: j.ticket })));
  return [...q.versions.locks(project), ...held,
    ...q.manual().filter(j => j.project === project).map(j => ({ path: '', ticket: j.ticket }))];
}

// The caller holds the scheduler's IMMEDIATE transaction. Check the entire
// batch, including live directory grants, before recording any file lock.
function reserveDiscovered(q, tx, job, files) {
  if (!files.length) return;
  const current = q.job(job.id);
  if (current.phase !== job.phase || current.request || !['starting', 'running'].includes(current.status) ||
      q.versions.get(job.id)?.state !== 'editing') refuse('任务状态已变化，请刷新');
  const occupied = locks(q, job.project).filter(lock => lock.ticket !== job.ticket && lock.ticket !== current.repairOf);
  for (const file of files) {
    const other = occupied.find(lock => !lock.path || overlap(key(file), key(lock.path)));
    if (other) refuse('二进制资产已被需求 #' + other.ticket + ' 占用：' + file);
  }
  q.versions.reserve({ ...current, paths: files }, tx.now);
  q.log(job.id, 'resource', '已自动补锁 ' + files.join('、'), tx.now);
}

function canUseChannel(q, project, center) {
  const target = { project, ...q.settings(project) };
  const manual = q.manual();
  if (q.writeBusy(target, true) || q.versions.lane() || manual.some(j => j.cwd && sameChannel(target, j))) return false;
  const jobs = q.current();
  const shared = q.sharedLocks(jobs);
  if (assetWait({ ...target, ue: true, exclusive: true }, shared)) return false;
  let state;
  return !jobs.some(j => {
    if (j.status === 'queued') return false;
    // Never advance HEAD while a new checkout or phase is taking its baseline.
    if (j.status === 'starting' && j.project === project) return true;
    if (!j.request) return channelConflict(j, target);
    // Manual publish and build retries check actual ownership only. While
    // paused, a saved phase request cannot run ahead of a manual verification.
    if (!center || center.paused || !j.request.ue || !sameChannel(target, j) ||
        center.runners.has(j.id) || center.platformWait(j.provider)) return false;
    state ??= resourceState(q, center.stopped, jobs, manual, shared);
    return center.runners.size < state.limit && !waiting(j, state).reason;
  });
}

function pendingBuilds(q, v) {
  return q.versions.pendingBuilds(v.project).filter(row => row.space === v.space &&
    row.cwd === v.cwd && row.task.targetBranch === v.task.targetBranch);
}

function completeBuilds(q, tx, v, mainBuild) {
  if (!mainBuild?.covered?.length || mainBuild.state !== 'succeeded') return;
  for (const row of pendingBuilds(q, v)) {
    if (!mainBuild.covered.includes(row.merged)) continue;
    q.versions.edit(row, 'merged', { mainBuild, buildPending: false }, tx.now);
    receipt(q, tx, row, mainBuild.message + ' · ' + mainBuild.commit, !q.has(row.ticket));
  }
}

function checkVersion(q, tx, body) {
  ensure(Number.isSafeInteger(body.job) && body.job > 0, '交付编号无效', 400);
  const version = q.versions.get(body.job);
  ensure(version && version.project === body.project, '找不到该项目交付', 404);
  ensure(version.updated === body.updated && !q.has(version.ticket), '版本已变化或任务仍在运行，请刷新');
  const ticket = tx.detail(version.ticket);
  ensure(ticket.revision === body.revision, '需求已有更新，请核对后重试');
  ensure((body.candidate ?? null) === (version.plan?.candidate ?? null), '候选版本已变化');
  return version;
}

function beginPublish(q, tx, v, automatic = false) {
  ensure(v.state === 'passed' && v.evidence?.code === 0 && v.evidence.candidate === v.plan?.candidate &&
    v.evidence.target === v.plan.target, '候选版本或检查结果已改变，请重新组合');
  ensure(!v.plan.resolution?.reasons.length || v.scopeReview?.candidate === v.plan.candidate,
    '此合并修复范围尚未复核');
  ensure(!q.has(v.ticket) && tx.detail(v.ticket).status === 'review', '交付状态已改变');
  if (v.operation) {
    if (v.operation.kind === 'undo') q.versions.guardInputs(v.operation.ticket);
    ensure(v.plan.target === v.task.base && (v.plan.candidate === v.tip || v.plan.externalHead), '主线已变化，请撤回后重新预览');
    ensure(!q.current().some(j => j.project === v.project && j.status !== 'queued' && !j.request) &&
      !q.manual().some(j => j.project === v.project),
      '请等待工程内的任务结束后再合入撤销或恢复');
  }
  // Auto-integration already checked the channel and older waiters in this transaction.
  if (!automatic) ensure(canUseChannel(q, v.project), `请等待 ${channelLabel(v)}或手动接单结束`);
  if (v.repair) ensure(q.versions.repairSource(v.ticket)?.job === v.repair.job, '合并需求原始版本已变化');
  return q.versions.edit(v, 'publishing', { reason: '', retryAt: null }, tx.now);
}

export class Workshop {
  constructor(center, validators = new Map(), builders = new Map()) {
    this.center = center;
    this.store = center.store;
    this.validators = validators;
    this.builders = builders;
    this.inflight = new Set();
    this.local = new LocalChanges();
    this.writing = new Set();
  }

  active(project) { return this.writing.has(project); }

  track(promise) {
    this.inflight.add(promise);
    const done = () => this.inflight.delete(promise);
    promise.then(done, done);
    return promise;
  }

  async close() {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
    this.local.close();
  }

  canSync(q, job) {
    if (job.status !== 'held' || !job.session || !job.dynamic || !job.isolated || job.request ||
        job.ue || job.mcpPort || job.building || job.exclusive) return false;
    const v = q.versions.get(job.id);
    const last = q.gitState(job.id);
    return !!(v?.state === 'editing' && v.task && v.task.head === v.task.base && !v.files.length &&
      !v.parent && !v.repair && !v.operation && v.space === q.versions.mode(job.project) &&
      v.task.head === last?.base?.head && v.task.name === last.base.branch && !last.resolving && Array.isArray(last.pending));
  }

  // Resolve just before each worker call. An unmet dependency must not
  // prevent reconciling a publication which already reached Git.
  withPrerequisites(v) {
    if (!v.dependsOn?.length) return v;
    const requirements = this.store.control(q => v.dependsOn.map(ticket =>
      q.versions.prerequisite(ticket) ?? { ticket }));
    return { ...v, requirements };
  }

  async open(job) {
    const { version, last } = this.store.control(q => ({ version: q.versions.get(job.id), last: q.gitState(job.id) }));
    ensure(version?.state === 'editing', '该任务缺少有效的独立工作区');
    const sync = job.manualSync || (job.dynamic && version.task && last && last.phase !== job.phase &&
      !version.repair && !version.parent && !version.operation && !version.files.length);
    let result;
    try {
      result = await work(sync ? 'syncPhase' : 'startPhase', { job, version: version.task ? version : this.withPrerequisites(version), last,
        force: !!job.manualSync, resolve: !!job.resolveSync });
    } catch (error) {
      if (sync) this.store.control((q, tx) => {
        const current = q.job(job.id);
        if (current.status !== 'starting' || current.phase !== job.phase ||
            q.versions.get(job.id)?.updated !== version.updated) return;
        q.releaseSyncReservations(current, job.syncGrant, tx.now, error.verifiedClean);
        const restored = error.restored;
        const pending = restored?.head === version.task.head ? restored.pending : last.pending;
        q.saveGit(job.id, { ...last, pending, syncConflict: error.syncConflict });
        const backup = restored?.backup || error.backup;
        if (backup) q.log(job.id, 'status', '工作区同步备份：' + backup, tx.now);
      });
      throw error;
    }
    const { task, git, discovered, backup, merged } = result;
    if (job.recoverAsset && !discovered.includes(job.recoverAsset)) {
      refuse('任务目录改动与上阶段记录不符，已保留现场');
    }
    this.store.control((q, tx) => {
      const current = q.job(job.id);
      ensure(current.status === 'starting' && current.phase === job.phase, '任务状态已变化，请刷新');
      reserveDiscovered(q, tx, job, discovered);
      const patch = { task };
      if (result.recovered) {
        patch.files = [...new Set([...version.files, ...result.recovered])];
        q.log(job.id, 'status', '已核对并恢复上次中断的任务提交 ' + task.head + '，仍需提交验收', tx.now);
      }
      const updated = q.versions.edit(version, 'editing', patch, tx.now);
      if (job.syncGrant) q.saveGrant({ ...job.syncGrant, updated: updated.updated, opened: true });
      q.saveGit(job.id, git);
      if (job.manualSync) {
        // Resuming has no acquisition receipt. Old reservations are still
        // owned until the next completed phase or an explicit handoff.
        q.log(job.id, 'status', job.resolveSync ? '已载入冲突副本，原会话仅可协调指定文本' : '工作区同步核验通过，继续原会话', tx.now);
      }
      if (backup) q.log(job.id, 'status', '工作区同步备份：' + backup, tx.now);
      if (merged?.length) q.log(job.id, 'status', (git.resolving ? '待原会话协调：' : '已三方合并文本文件：') +
        (git.resolving || merged).join('、'), tx.now);
      if (!version.task) q.log(job.id, 'status', '独立工作区 ' + task.path + ' · ' + task.head, tx.now);
      else if (!result.recovered && version.task.head !== task.head) {
        q.log(job.id, 'status', `任务工作区已同步至 ${task.head}，保留 ${git.pending.length} 个未提交改动`, tx.now);
      }
    });
    return { git, task, repair: version.repair };
  }

  async finish(job, result, last) {
    const payload = this.store.control(q => {
      const version = q.versions.get(job.id);
      const requirements = result && !result.files?.length && !version.files.length
        ? q.versions.reviewInputs(version) : undefined;
      return { job, version, result, last, requirements };
    });
    const finished = await work('endPhase', payload);
    if (!finished.discovered?.length) return finished;
    this.store.control((q, tx) => reserveDiscovered(q, tx, job, finished.discovered));
    return result ? work('endPhase', { ...payload, approved: finished.git }) : finished;
  }

  record(q, tx, job, result, finished) {
    const v = q.versions.get(job.id);
    const { git, tip, files } = finished;
    // Whole-project stages may have discovered new assets. Transfer their
    // ownership before giving up the short-lived execution and editor grants.
    if (git.assets.length) q.versions.reserve({ ...job, paths: git.assets }, tx.now);
    if (!result) {
      q.versions.keep(job.ticket, [...v.files, ...git.assets]);
      q.saveGit(job.id, git);
      return;
    }
    const changed = !!files.length;
    if (!changed) ensure(q.versions.validReview(v, finished.requirements),
      '前置需求或历史交付已变化，请核对版本后重新验证');
    q.versions.keep(job.ticket, files);
    if (changed) {
      result.result = result.result.slice(0, 19840) + '\n独立分支提交 ' + tip + '（合入状态见需求动态）';
      q.log(job.id, 'status', '已冻结任务提交 ' + tip + '，等待组合验证', tx.now);
    }
    const t = tx.detail(job.ticket);
    // A build diagnosis must be able to finish even if an upstream ticket
    // reopened. Its report still relies on the inputs of the failed merge.
    let { dependsOn } = v, verified = finished.requirements;
    if (!changed && !dependsOn?.length) {
      const failed = q.versions.failedBuild(v.ticket);
      const prior = failed && q.versions.get(failed.job);
      if (prior?.dependsOn?.length) {
        dependsOn = prior.dependsOn;
        verified = [...(prior.verified ?? []), ...verified];
      }
    }
    q.versions.edit(v, changed ? 'waiting' : 'empty', {
      files, tip, dependsOn, verified, ...snapshotDelivery(t, result),
    }, tx.now);
  }

  // Preparing a tree never changes the formal checkout and never consumes
  // the editor channel. Only one such job is prepared at a time on this machine.
  pump() {
    if (this.center.paused || this.center.closing || this.planning) return;
    // Advance a ready candidate first. Planning another candidate for its
    // target would repeat the merge as soon as this one publishes.
    this.autoIntegrate();
    const task = this.store.control((q, tx) => {
      const next = q.versions.next(tx.now, this.integrating);
      if (next) return q.versions.edit(next, 'preparing', { retryAt: null, awaitingInputs: undefined }, tx.now);
    });
    if (!task) {
      this.checkAdvances();
      this.cleanAccepted();
      recycleNext(this);
      return;
    }
    this.planning = true;
    this.track(this.prepare(task).catch(() => this.center.pause('集成状态写入失败，已暂停派发')).finally(() => {
      this.planning = false;
      if (!this.center.closing) this.pump();
    }));
  }

  // External Git commits have no board event. Only probe deliveries stopped
  // by an old status failure, exhausted transient errors or a dirty checkout.
  checkAdvances() {
    if (this.probing || Date.now() < this.nextProbe) return;
    this.nextProbe = Date.now() + 30000;
    const rows = this.store.control(q => q.db.prepare(
      "SELECT job FROM versions WHERE state IN ('blocked','passed')"
    ).all().map(({ job }) => q.versions.get(job)).filter(v =>
      v.plan?.target && !v.interrupted && this.automatic(v.cwd) &&
      (v.gitBlocked || v.reason === legacyStatus || v.reason?.startsWith('正式工程有本地改动'))));
    if (!rows.length) return;
    this.probing = true;
    this.track((async () => {
      for (const row of rows) {
        if (this.center.paused || this.center.closing) break;
        const advanced = await work('advancedTarget', row).catch(() => false);
        if (!advanced || this.center.paused || this.center.closing) continue;
        this.store.control((q, tx) => {
          if (q.versions.get(row.job)?.updated === row.updated)
            retarget(q, tx, row.project, advanced, row.job);
        });
      }
    })().catch(() => this.center.pause('更新主线状态失败，请检查数据库'))
      .finally(() => { this.probing = false; }));
  }

  cacheBusy(q, project) {
    return this.active(project) || q.versions.lane()?.project === project ||
      q.current().some(j => j.project === project) || q.manual().some(j => j.project === project);
  }

  // One low-priority worker, outside the HTTP request and SQLite transaction.
  // A stopped service leaves the request pending. No historical backfill.
  cleanAccepted() {
    if (this.cleaning || this.center.paused || this.center.closing) return;
    const v = this.store.control((q, tx) => {
      for (const { job, project } of q.versions.pendingCaches(tx.now)) {
        if (this.cacheBusy(q, project)) continue;
        const row = q.versions.get(job);
        if (acceptedWorkspace(q, row)) return row;
        cacheReceipt(q, tx, row, { state: 'skipped', reason: '需求、项目设置或工作区已变化' });
      }
    });
    if (!v) return;
    this.cleaning = v;
    const confirm = () => !this.center.paused && !this.center.closing && this.store.control(q => {
      const row = q.versions.get(v.job);
      return row?.updated === v.updated && !this.cacheBusy(q, v.project) && acceptedWorkspace(q, row);
    });
    const { cwd, space, task, state, tip, merged, engineProfile } = v;
    const cacheRetries = v.cacheCleanup.retries ?? 0;
    this.track(work('cleanTaskCache', { cwd, space, task, state, tip, merged, engineProfile, cacheRetries }, confirm)
      .catch(() => ({ state: 'skipped', reason: '缓存清理进程未能返回结果，请核对工作区' }))
      .then(result => {
        if (!result) return;
        this.store.control((q, tx) => {
          const row = q.versions.get(v.job);
          if (row?.updated === v.updated) cacheReceipt(q, tx, row, result);
        });
      }).finally(() => { this.cleaning = null; }));
  }

  async prepare(v) {
    let plan;
    try {
      plan = await work('plan', { ...this.withPrerequisites(v), id: v.job });
      if (v.operation) ensure(plan.target === v.task.base && plan.candidate === v.tip && !plan.conflicts.length,
        '主线已变化，请撤回本次交付并重新预览撤销或恢复');
    } catch (error) {
      this.store.control((q, tx) => {
        if (q.versions.get(v.job)?.updated !== v.updated) return;
        if (waitForInputs(q, tx, v, error) || recoverGit(q, tx, v, error)) return;
        const reason = failureReason(v, error);
        q.versions.edit(v, 'blocked', { reason, gitBlocked: !!error.recovery }, tx.now);
        receipt(q, tx, v, reason);
      });
      return;
    }
    this.store.control((q, tx) => {
      if (q.versions.get(v.job)?.updated !== v.updated) return;
      if (plan.conflicts.length) {
        // Manual publication may have started while merge-tree was running.
        // Its first-parent commit has no durable source until the build returns.
        const lane = q.versions.lane();
        if (lane?.project === v.project && lane.state === 'publishing') {
          q.versions.edit(v, 'waiting', {}, tx.now);
          return;
        }
        const repair = requestRepair(q, tx, v, plan, '文本或结构冲突');
        receipt(q, tx, v, repair.reason);
      } else if (plan.resolution?.reasons.length) {
        const reason = '合并修复需要制作人复核。' + plan.resolution.reasons.join('、');
        q.versions.edit(v, 'attention', { plan, reason, evidence: null, scopeReview: null }, tx.now);
        receipt(q, tx, v, reason);
      } else {
        q.versions.edit(v, 'ready', { plan, reason: '', evidence: null, interrupted: false }, tx.now);
        receipt(q, tx, v, '组合候选 ' + plan.candidate + ' · 待独立验证');
      }
    });
  }

  automatic(cwd) {
    const validator = this.validators.get(key(cwd));
    // A configured manual validator must never be launched or silently bypassed.
    return !validator || validator.auto === true;
  }

  autoIntegrate() {
    if (this.integrating) return;
    const next = this.store.control((q, tx) => {
      if (q.versions.lane()) return;
      const ready = q.db.prepare(`SELECT job FROM versions WHERE state IN ('ready','passed')
        ORDER BY state='passed' DESC,updated,job`).all();
      for (const { job } of ready) {
        const v = q.versions.get(job);
        if (v.operation || v.manualOnly || v.interrupted || (v.retryAt ? v.retryAt > tx.now : v.reason) || !this.automatic(v.cwd) ||
            this.active(v.project) || !canUseChannel(q, v.project, this.center)) continue;
        const config = q.settings(v.project);
        if (!config?.isolated || config.cwd !== v.cwd || q.versions.mode(v.project) !== v.space) continue;
        if (v.state === 'passed') return beginPublish(q, tx, v, true);
        return q.versions.edit(v, 'loading', { reason: '' }, tx.now);
      }
    });
    if (!next) return;
    this.integrating = next.project;
    const run = next.state === 'publishing' ? this.publish(next, 'QuestBoard', true) : this.load(next, true);
    this.track(run.catch(() => {
      // Normal failures have already recorded a reason and stopped this item.
      // A failed state write must not start an unbounded retry loop.
      if (this.store.control(q => busyVersions.includes(q.versions.get(next.job)?.state))) {
        this.center.pause('自动合入状态保存失败，请检查数据库');
      }
    }).finally(() => {
      this.integrating = null;
      if (!this.center.closing) this.center.pump();
    }));
  }

  dashboard(q, tx, project) {
    const config = q.settings(project);
    ensure(config?.isolated, '请先在执行设置中启用独立工作区');
    const lookup = q.db.prepare(`SELECT t.title,t.revision,t.status,
        (SELECT job FROM events WHERE ticket=t.id AND action='submit' ORDER BY id DESC LIMIT 1) AS submission
      FROM tickets t JOIN jobs j ON j.ticket=t.id WHERE j.id=?`);
    const rows = q.versions.list(project).filter(v => v.cwd === config.cwd);
    const used = new Set(rows.flatMap(v => ['editing', 'returned'].includes(v.state)
      ? [v.task?.path, v.previous?.path] : []));
    const items = rows.map(v => {
      const t = lookup.get(v.job);
      return { job: v.job, ticket: v.ticket, title: t.title, state: v.state, updated: v.updated,
        awaitingAcceptance: t.status === 'review' && t.submission === v.job && v.state === 'merged' && !v.buildPending,
        canRetryBuild: !!v.buildPending && this.building !== v.job, holdsSlot: !!v.slotOwner && !!v.buildPending,
        manualOnly: !!(v.operation || v.manualOnly), operation: v.operation, pinned: v.pinned,
        revision: t.revision, task: v.task, tip: v.tip, files: v.files, plan: v.plan,
        mainBuild: this.building === v.job ? { state: 'running' } : v.mainBuild,
        verifyPath: v.verifyPath, evidence: v.evidence, reason: v.state === 'canceled'
          ? '执行已结束，保留任务目录。请在执行记录中核对原因和未交付的文件。' : v.reason,
        repairTicket: v.repairTicket, retiredAt: v.retiredAt, attached: !!(v.task && used.has(v.task.path)),
        cacheCleanup: this.cleaning?.job === v.job ? { ...v.cacheCleanup, state: 'running' } : v.cacheCleanup,
        repairOf: v.repair?.ticket, interrupted: !!v.interrupted, merged: v.merged };
    });
    const lane = q.versions.lane();
    return { items, historyEnabled: true, locks: locks(q, project), hasValidator: this.validators.has(key(config.cwd)),
      automatic: this.automatic(config.cwd),
      lane: lane && { project: lane.project, job: lane.job, ticket: lane.ticket },
      directory: area(config.cwd, q.versions.mode(project)) };
  }

  command(path, body) {
    const action = path.slice(versionPath.length);
    const result = this.perform(action, body);
    if (['pulse', 'list', 'scan', 'tree', 'open', 'diff', 'history', 'history-preview'].includes(action)) return this.track(result);
    return this.track(result.finally(() => {
      if (!this.center.closing) this.center.pump();
    }));
  }

  async perform(action, body) {
    const { project } = body;
    const cwd = this.store.control((q, tx) => {
      ensure(tx.project(project) === project, '项目编号无效', 400);
      const config = q.settings(project);
      ensure(config?.isolated && (action === 'pulse' || body.cwd === config.cwd), '工程目录或隔离设置已改变，请重新打开');
      return config.cwd;
    });
    if (action === 'list') return this.store.control((q, tx) => this.dashboard(q, tx, project));
    if (action === 'retry-build') return this.retryBuild(body, cwd);
    if (action === 'history') return this.store.control(q => history(this, q, project, cwd));
    if (action === 'pin' || action === 'recycle-retry')
      return this.store.control((q, tx) => pinOrRetry(this, q, tx, action, body));
    if (action === 'history-preview' || action === 'history-apply') return reverseDelivery(this, action, body);
    if (action === 'pulse') return { total: (await this.local.scan(cwd)).total };
    if (action === 'scan') return this.local.scan(cwd, body.force === true);
    if (action === 'tree') return work('folderFiles', { cwd, path: body.path, offset: body.offset });
    if (action === 'open') return work('openFile', { cwd, path: body.path });
    if (action === 'retire') {
      const v = this.store.control((q, tx) => {
        const row = checkVersion(q, tx, body);
        ensure(!row.pinned, '该工作区已设为永久保留，请先取消保留');
        ensure(!this.cleaning || this.cleaning.task.path !== row.task?.path, '正在清理该工作区的编译缓存，请稍后再回收');
        ensure(!this.active(project) && row.cwd === cwd && !q.versions.lane() && !row.retiredAt && !row.buildPending &&
          ['merged', 'abandoned', 'canceled', 'empty'].includes(row.state) &&
          row.task && !q.versions.attached(row.task.path), '任务目录仍在使用、已经回收或正在验证');
        ensure(body.confirm === (row.tip || row.task.head), '请核对待回收的任务版本');
        q.fileWrites.add(project);
        return row;
      });
      this.writing.add(project);
      try {
        const result = await work('retireTask', v);
        this.store.control((q, tx) => q.versions.retired(v.task.path, tx.now));
        return result;
      } finally {
        this.writing.delete(project);
        this.store.control(q => { q.fileWrites.delete(project); });
      }
    }
    if (action === 'diff') {
      const job = body.job && this.store.control(q => q.versions.get(body.job));
      if (body.job) ensure(job?.project === project && job.tip && job.cwd === cwd, '交付不属于当前工程', 403);
      return work('viewDiff', { cwd, path: body.path, job, resolution: body.resolution === true });
    }
    if (action === 'save' || action === 'commit') {
      const link = action === 'commit' && body.ticket != null;
      const actor = link && text(body.actor, 64);
      const message = action === 'commit' && text(body.message, 1000);
      const held = this.store.control((q, tx) => {
        ensure(!q.writeBusy({ cwd }) && !this.active(project) && !q.versions.list(project).some(v => v.state === 'publishing'),
          '正式工程正在写入，请稍后重试');
        if (link) {
          const ticket = tx.detail(body.ticket);
          ensure(ticket.project === project && ticket.revision === body.revision &&
            !q.has(ticket.id), '关联的需求已变化或正在派发，请重新选择');
        }
        const result = locks(q, project);
        q.fileWrites.add(project);
        return result;
      });
      this.writing.add(project);
      try {
        const result = await work(action === 'save' ? 'saveFile' : 'commitFiles', {
          cwd, locks: held, path: body.path, version: body.version, text: body.text,
          head: body.head, branch: body.branch, files: body.files, message,
          ticket: link ? body.ticket : undefined,
        });
        if (result.commit) {
          try {
            this.store.control((q, tx) => {
              if (link) tx.noteCommit(body.ticket, actor, result.commit, message);
              retarget(q, tx, project, result.commit);
            });
          } catch { ensure(false, '已完成 Git 提交 ' + result.commit + '，看板记录失败，请核对提交和待合版本'); }
        }
        this.local.invalidate(cwd);
        return result;
      } finally {
        this.writing.delete(project);
        this.store.control(q => { q.fileWrites.delete(project); });
      }
    }
    // A crash between Git fast-forward and the SQLite receipt can leave a
    // published delivery at "passed". Never discard an applied candidate.
    let external;
    if (action === 'withdraw' || action === 'retry') {
      const version = this.store.control((q, tx) => checkVersion(q, tx, body));
      if (version.task && version.tip &&
          (version.operation || version.plan?.candidate || version.interrupted || version.state === 'blocked')) {
        external = await work('checkUnpublished', { ...version, recheck: action === 'retry',
          confirmHead: action === 'withdraw' && body.confirmHead });
      }
    }
    let actor, note;
    const v = this.store.control((q, tx) => {
      const current = checkVersion(q, tx, body);
      ensure(current.cwd === cwd && !this.active(project), '工程正在写入，请稍后重试');
      const requireState = (...allowed) => ensure(allowed.includes(current.state), '当前阶段不能进行此操作');
      const update = (state, patch = {}) => q.versions.edit(current, state, patch, tx.now);
      switch (action) {
        case 'confirm-scope': {
          requireState('attention');
          const candidate = current.plan.candidate;
          const actor = text(body.actor, 64);
          const note = text(body.note, 6000);
          update('ready', { scopeReview: { candidate, actor, note, time: tx.now }, reason: '' });
          receipt(q, tx, current, actor + ' 复核了合并修复范围 ' + candidate + '\n' + note);
          return;
        }
        case 'withdraw': {
          requireState('returned', 'ready', 'blocked', 'waiting', 'passed', 'fixing', ...(current.operation ? ['attention'] : []));
          ensure(!current.repair, '合并需求请退回修改，或由制作人撤回原交付');
          ensure(body.confirm === current.tip, '撤回前请核对提交号');
          const actor = text(body.actor, 64);
          if (current.repairTicket) {
            const child = q.versions.latest(current.repairTicket);
            ensure(!q.has(current.repairTicket) && (!child || child.state === 'returned'),
              '请先停止合并需求并退回待验收的修复');
            if (child) q.versions.edit(child, 'abandoned', { reason: '原始交付已撤回' }, tx.now);
            q.versions.keep(current.repairTicket, []);
            tx.cancelRepair(current.repairTicket, actor);
          }
          if (current.operation) {
            q.db.prepare('DELETE FROM history_drafts WHERE ticket=?').run(current.ticket);
            tx.cancelOperation(current.ticket, actor, '已撤回本次操作，未修改主线。');
          } else if (current.state !== 'returned') {
            tx.reopen(current.ticket, actor, external?.declined
              ? '本轮外部合入未获确认，已撤回交付并保留主线改动，请从主线重新派发。' + external.declined
              : '已撤回待合入版本，保留任务分支，下次从主线开始。');
          }
          q.versions.keep(current.ticket, []);
          update('abandoned', { reason: current.task ? '已撤回，保留工作区和任务分支' : '已撤回未完成的操作，请核对本地目录' });
          receipt(q, tx, current, '制作人撤回待合入交付，释放资产占用');
          return;
        }
        case 'retry': {
          requireState('ready', 'blocked', 'passed', 'attention');
          ensure(!current.operation || current.task, '上次操作中断，请撤回后重新预览');
          const reason = external ? '已定位外部合入 ' + external.candidate + '，请重新载入验证后同步记录' : '';
          const stage = external?.resolution?.reasons.length ? 'attention' : 'ready';
          update(external ? stage : 'waiting', { plan: external ?? null, awaitingInputs: undefined, evidence: null, reason, verifyPath: null,
            interrupted: false, manualOnly: !!(external || current.operation), gitAttempts: 0, retryAt: null, gitBlocked: false,
            scopeReview: null });
          if (external) receipt(q, tx, current, reason);
          return;
        }
        case 'load':
          requireState('ready');
          ensure(canUseChannel(q, project, this.center), `${channelLabel(current)}正被使用或已有较早申请，请稍后载入`);
          return update('loading', { reason: '' });
        case 'release':
          requireState('testing');
          ensure(body.confirm === current.plan.candidate, '请先确认编辑器与验证程序已停止');
          update('ready', { interrupted: false, reason: '验证已释放，需要重新载入', evidence: null, manualOnly: true });
          return;
        case 'check': case 'pass': case 'fail':
          requireState('testing');
          ensure(current.verifyPath && !current.interrupted, '请确认进程已停止，先释放后重新载入');
          ensure(body.candidate === current.plan.candidate, '请确认实际验证的候选版本');
          if (action === 'check') ensure(this.validators.has(key(cwd)), '请先配置本机验证程序');
          else {
            note = action === 'pass' && !body.note ? '已手动确认候选版本。' : text(body.note, 6000);
            actor = text(body.actor, 64);
          }
          return update('checking', { reason: '' });
        case 'publish':
          requireState('passed');
          ensure(body.candidate === current.plan.candidate && current.evidence, '请核对即将合入的准确版本');
          actor = text(body.actor, 64);
          return beginPublish(q, tx, current);
        default: ensure(false, '没有此版本操作', 404);
      }
    });
    if (!v) return { ok: true };
    if (action === 'load') return this.load(v, false);
    if (action === 'publish') return this.publish(v, actor);
    return this.check(v, action, { actor, note });
  }

  async load(v, automatic) {
    let path;
    try {
      path = await work('loadVerification', this.withPrerequisites(v));
    } catch (error) {
      this.store.control((q, tx) => {
        if (waitForInputs(q, tx, v, error) || (automatic && recoverGit(q, tx, v, error))) return;
        const reason = failureReason(v, error);
        q.versions.edit(v, 'blocked', { reason, gitBlocked: automatic && !!error.recovery }, tx.now);
        receipt(q, tx, v, reason);
      });
      throw error;
    }
    if (automatic && (this.center.paused || this.center.closing)) {
      this.store.control((q, tx) => q.versions.edit(v, 'ready', { verifyPath: null }, tx.now));
      return;
    }
    const next = this.store.control((q, tx) => q.versions.edit(v, automatic ? 'checking' : 'testing',
      { verifyPath: path, interrupted: false, reason: '' }, tx.now));
    if (automatic) return this.check(next, this.validators.has(key(v.cwd)) ? 'check' : 'checkout', {}, true);
    return { path, candidate: v.plan.candidate };
  }

  async check(v, action, manual, automatic = false) {
    const auto = action === 'check';
    const structural = action === 'checkout';
    const actor = structural ? 'QuestBoard' : auto ? '本机验证程序' : manual.actor;
    let result;
    try {
      await work('confirmVerification', v);
      if (structural) {
        result = { code: 0, note: '已核对候选基准、交付范围、冲突标记和验证工作区。未运行额外的编译或实机测试。' };
      } else if (auto) {
        result = await validateBuild(this.validators.get(key(v.cwd)), v);
      } else {
        result = { code: action === 'pass' ? 0 : 42, note: manual.note };
      }
      if (auto) await work('confirmVerification', v);
    } catch (error) {
      this.store.control((q, tx) => {
        if (automatic && recoverGit(q, tx, v, error)) return;
        const reason = failureReason(v, error);
        const blocked = structural || !!error.validatorStopped || (automatic && !!error.recovery);
        q.versions.edit(v, blocked ? 'blocked' : 'testing', { reason, gitBlocked: blocked && !!error.recovery,
          interrupted: !!error.validatorUncertain }, tx.now);
        receipt(q, tx, v, reason);
      });
      throw error;
    }
    return this.store.control((q, tx) => {
      const { code, note } = result;
      const evidence = { actor, note, candidate: v.plan.candidate, target: v.plan.target, time: tx.now, code,
        method: structural ? 'checkout' : auto ? 'validator' : 'manual' };
      if (code === 0) {
        q.versions.edit(v, 'passed', { evidence, reason: '', manualOnly: !!(v.operation || v.plan.externalHead) }, tx.now);
        receipt(q, tx, v, actor + ' 确认通过 ' + v.plan.candidate + ' · 主线 ' + v.plan.target + '\n' + note);
      } else if (code === 42 && (v.operation || v.plan.externalHead)) {
        q.versions.edit(v, 'blocked', { evidence, reason: '验证失败，请核对后重试或撤回。\n' + note }, tx.now);
        receipt(q, tx, v, note);
      } else if (code === 42) {
        const next = requestRepair(q, tx, v, v.plan, note);
        receipt(q, tx, v, next.reason + '\n' + note);
      } else {
        q.versions.edit(v, 'testing', { reason: '验证未通过。请区分环境故障与组合回归。\n' + note }, tx.now);
      }
      return { ok: true, code };
    });
  }

  async runBuild(v, commit, retry = false) {
    const builder = this.builders.get(key(v.cwd));
    const pending = this.store.control(q => [...new Set(pendingBuilds(q, v).map(row => row.merged))]);
    const hold = builder && this.store.control(q => q.holdWrite(v.project, 'build', v.job, v.cwd));
    this.building = v.job;
    let uncertain = false;
    try {
      const result = await work('buildMain', { cwd: v.cwd, ticket: v.ticket, commit,
        branch: v.task.targetBranch, builder, pending, retry });
      uncertain = !!result?.uncertain;
      if (result || !builder || v.engineProfile !== 'unreal') return result;
    } catch (error) {
      // A lost worker may have left a compiler running. A reported Git
      // preflight error or a normal nonzero exit does not need a manual unlock.
      uncertain = !!hold && !error.status;
    } finally {
      this.building = undefined;
      if (hold) this.store.control(q => q.finishWrite(hold, uncertain));
      if (uncertain) this.center.pause('无法确认主工程编译已退出，请检查进程并在控制中心释放占用');
    }
    return { state: 'failed', commit, time: Date.now(), uncertain, message: '无法确认主工程编译结果，请检查主线和编译日志' };
  }

  async retryBuild(body, cwd) {
    const actor = text(body.actor, 64);
    const v = this.store.control((q, tx) => {
      const row = checkVersion(q, tx, body);
      ensure(row.cwd === cwd && row.space === q.versions.mode(row.project) &&
        row.state === 'merged' && row.buildPending, '没有需要重试的主工程编译');
      ensure(this.builders.has(key(cwd)), '请先恢复主工程自动编译配置');
      ensure(!this.active(row.project) && canUseChannel(q, row.project),
        '请等待工程写入、验证或 UE 通道释放');
      // Reuse the publisher's exclusion rules. The persisted failure remains
      // outstanding if the process stops before a success receipt is saved.
      q.versions.buildLane = { ...row, channelRoots: q.settings(row.project).channelRoots };
      q.fileWrites.add(row.project);
      return row;
    });
    this.writing.add(v.project);
    try {
      const mainBuild = await this.runBuild(v, v.merged, true);
      this.store.control((q, tx) => {
        ensure(mainBuild, '无法识别主工程，请核对工程与编译配置');
        if (mainBuild.state === 'succeeded') {
          ensure(mainBuild.covered?.includes(v.merged), '编译结果不包含待确认的合入版本');
          completeBuilds(q, tx, v, mainBuild);
        } else {
          q.versions.edit(v, 'merged', { mainBuild }, tx.now);
        }
        receipt(q, tx, v, actor + ' 重试主工程编译 · ' + mainBuild.message, false);
      });
      return { mainBuild };
    } finally {
      this.writing.delete(v.project);
      this.store.control(q => {
        q.fileWrites.delete(v.project);
        q.versions.buildLane = undefined;
      });
      this.local.invalidate(cwd);
    }
  }

  async publish(v, actor, automatic = false) {
    let commit;
    this.writing.add(v.project);
    if (v.operation) this.store.control(q => q.fileWrites.add(v.project));
    try {
      const delivery = this.withPrerequisites(v);
      const head = await work('publish', delivery);
      commit = v.plan.candidate;
      const mainBuild = needsMainBuild(v) ? await this.runBuild(v, commit, head !== commit) : undefined;
      this.store.control((q, tx) => {
        completeBuilds(q, tx, v, mainBuild);
        const rows = [v];
        if (v.repair) rows.push(q.versions.repairSource(v.ticket));
        for (const row of rows) {
          ensure(row, '找不到原始合并交付，请人工核对');
          const message = '已合入本地分支 ' + v.task.targetBranch + ' · ' + commit +
            (v.repair ? ' · 合并需求 #' + v.ticket : '') + '\n' + v.evidence.actor + '　' + v.evidence.note;
          tx.integrated(row.ticket, actor, message);
          const resolved = row === v ? {} : {
            // The parent's normal diff must show the approved result, not
            // the private conflict-marker commit the repair started from.
            originalPlan: row.plan, plan: { ...v.plan, tip: row.tip, resolution: undefined },
          };
          const buildPending = mainBuild?.state === 'failed' && this.builders.has(key(v.cwd));
          q.versions.edit(row, 'merged', { ...resolved, merged: commit, mergedBy: actor, buildPending, reason: '', interrupted: false,
            verified: buildPending ? delivery.requirements : undefined, evidence: v.evidence, mainBuild }, tx.now);
          q.versions.keep(row.ticket, []);
          receipt(q, tx, row, message);
          if (mainBuild) receipt(q, tx, row, mainBuild.message, false);
        }
        if (v.operation) recordOperation(q, tx, v, actor, commit);
        retarget(q, tx, v.project, head);
      });
    } catch (error) {
      this.store.control((q, tx) => {
        if (!commit && (waitForInputs(q, tx, v, error) || (automatic && recoverGit(q, tx, v, error)))) return;
        const reason = commit ? 'Git 已合入，请重试合入以同步记录 ' + commit : failureReason(v, error);
        // Losing the worker without a reply also leaves the Git outcome unknown.
        const interrupted = !!commit || !!v.interrupted || error.recovery === 'uncertain' || !error.status;
        q.versions.edit(v, 'passed', { reason, manualOnly: true, interrupted }, tx.now);
        receipt(q, tx, v, reason);
      });
      throw error;
    } finally {
      this.local.invalidate(v.cwd);
      if (v.operation) this.store.control(q => q.fileWrites.delete(v.project));
      this.writing.delete(v.project);
    }
    return { commit };
  }
}
