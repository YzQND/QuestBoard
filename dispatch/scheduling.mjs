import { assetBlockers, assetWait } from './versions.mjs';
import { channelConflict, chatConflict, conflict } from './resources.mjs';
import { channelLabel, legacyChannel } from './engines.mjs';

export const desired = job => job.request ? { ...job, ...job.request } : job;

// A phase may retain an isolated asset or an unfinished shared file.
export function assetCycle(jobs, locks) {
  if (locks.length < 2) return;
  const owners = new Set(locks.map(lock => lock.ticket));
  const waiting = jobs.filter(j => (j.request || j.status === 'queued') &&
    (owners.has(j.ticket) || owners.has(j.repairOf)));
  const nodes = new Map();
  for (const job of waiting) {
    nodes.set(job.ticket, job);
    if (job.repairOf) nodes.set(job.repairOf, job);
  }
  const path = [], done = new Set();
  function visit(job) {
    if (!job || done.has(job)) return;
    if (path.includes(job)) return path.slice(path.indexOf(job));
    path.push(job);
    for (const lock of assetBlockers(desired(job), locks)) {
      const found = visit(nodes.get(lock.ticket));
      if (found) return found;
    }
    path.pop();
    done.add(job);
  }
  for (const job of waiting) {
    const cycle = visit(job);
    if (cycle) return cycle;
  }
}

export function breakCycle(q, jobs, locks, now) {
  const cycle = assetCycle(jobs, locks);
  const last = cycle?.filter(j => j.request).sort((a, b) => b.sequence - a.sequence)[0];
  if (!last) return false;
  const tickets = [...cycle, cycle[0]].map(j => j.ticket);
  const message = '资产循环等待 #' + tickets.join(' → #') + '，已撤回本轮申请并保留已有修改和资产锁';
  const hold = last.waitCycle.length || last.phase >= 12;
  // One read-only replan in the same slot. A repeated cycle requires a
  // decision instead of paying for an unbounded stream of identical turns.
  q.db.prepare('UPDATE job_phases SET waitCycle=?,request=? WHERE job=?').run(
    JSON.stringify(tickets), hold ? null : JSON.stringify({ paths: [], ue: false, exclusive: false,
      replan: true, reason: message }), last.id);
  if (hold) q.update(last, 'held', message + '，请缩小申请范围后继续', now);
  else {
    q.bumpControl(last.id);
    q.log(last.id, 'resource', message + '，原会话将只读重新规划一次', now);
  }
  return true;
}

// A verifier yields only to a phase the scheduler can actually grant.
export function resourceState(q, stopped, jobs = q.current(), manual = q.manual(), shared = q.sharedLocks(jobs)) {
  const occupying = jobs.filter(j => j.status !== 'queued' && !j.request).concat(manual.filter(j => j.cwd));
  return { manual, jobs, occupying, ...q.capacity(jobs, manual),
    editors: occupying.filter(j => j.ue && legacyChannel(j)).length,
    locks: q.versions.allLocks().concat(shared), writing: q.fileWrites,
    writeFolders: q.writeFolders(), building: q.buildBusy(), stopped };
}

// The scheduler and the control center use the same admission decision.
export function waiting(job, state) {
  const target = desired(job);
  const blockers = new Set();
  let reason = '';
  function block(message, ticket) {
    reason ||= message;
    if (ticket) blockers.add(ticket);
  }
  const pending = job.request ? null : state.dependencies.get(job.id);
  if (pending) {
    reason = '等待前置交付或主工程编译完成 · #' + pending.join('、#');
    for (const id of pending) blockers.add(id);
  }
  if (state.stopped.has(job.provider)) block(state.stopped.get(job.provider));
  const lane = state.lane;
  if (lane && (channelConflict(target, lane) ||
      ((target.exclusive || lane.state === 'publishing') && target.project === lane.project)))
    block(channelLabel(target) + '正在验证交付 #' + lane.ticket, lane.ticket);
  // A new branch changes what an in-flight producer may write to main.
  // Existing private phases do not need the checkout again.
  const startingBranch = job.isolated && job.status === 'queued' && chatConflict({ cwd: job.cwd }, state.writeFolders ?? []);
  if (startingBranch || chatConflict(target, state.writeFolders ?? []) || (target.ue && state.building && legacyChannel(target)))
    block('等待对话或编译结束后写入工程');
  if (state.writing.has(job.project)) block('正在处理人工变更');
  const retained = assetBlockers(target, state.locks);
  if (retained.length) {
    const cycle = retained.find(lock => !lock.cwd && state.needsJob?.(lock.ticket, job));
    if (cycle) reason ||= '资产循环等待 · #' + cycle.ticket + ' 依赖本需求并保留 ' + cycle.path +
      '，请缩小申请范围或撤回相关交付';
    reason ||= assetWait(target, retained);
    for (const lock of retained) blockers.add(lock.ticket);
  }
  for (const other of state.occupying) {
    const why = conflict(target, other);
    if (why) block(why + ' · 等待 #' + other.ticket + ' 释放', other.ticket);
  }
  if (target.ue && legacyChannel(target) && state.editors >= state.ueLimit) {
    for (const other of state.occupying)
      if (other.ue && legacyChannel(other)) block('UE 通道已满', other.ticket);
  }
  if (!reason) for (const earlier of state.jobs) {
    if (state.stopped.has(earlier.provider) || !earlier.request || (job.request && earlier.sequence >= job.sequence)) continue;
    // A contender for a retained asset must not prevent its owner from finishing.
    if (!state.available(earlier) || assetWait(desired(earlier), state.locks)) continue;
    if (conflict(target, desired(earlier))) block('等待较早申请的 #' + earlier.ticket + ' 获取资源', earlier.ticket);
  }
  if (!reason && !state.available(job)) reason = state.legacyWaiters && state.active < state.limit
    ? '等待升级前已启动的独立任务继续执行' : '执行名额已满';
  return { reason, waitingFor: [...blockers] };
}

// A queued dependency reserves neither a checkout nor a slot. Re-evaluate
// the recorded delivery in the same transaction that can admit the job.
export function dependencies(q, jobs, slots) {
  const result = new Map();
  const ready = new Map(), barriers = new Map();
  for (const job of jobs) {
    if (job.status !== 'queued' || !job.isolated) continue;
    const pending = job.dependsOn.filter(id => {
      if (!ready.has(id)) ready.set(id, q.versions.satisfied(id));
      return !ready.get(id);
    });
    // A reserved rework or repair can continue through the build barrier,
    // but still needs its original prerequisites before opening the checkout.
    if (!job.repairOf && !slots.has(job.slotOwner)) {
      if (!barriers.has(job.project)) barriers.set(job.project, q.versions.startBarriers(job.project));
      for (const id of barriers.get(job.project)) if (id !== job.ticket && !pending.includes(id)) pending.push(id);
    }
    if (pending.length) result.set(job.id, pending);
  }
  return result;
}
