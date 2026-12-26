import { Versions, assetBlockers, upstreamTickets } from './versions.mjs';
import { assetCycle } from './scheduling.mjs';
import { runtimePath, storedPath } from './paths.mjs';
import { chatConflict, conflict, key, overlap } from './resources.mjs';
import { channelLabel, engineName, engineProfile, legacyChannel, sameChannel } from './engines.mjs';

export function ensure(condition, message, status = 409) {
  if (!condition) throw Object.assign(new Error(message), { status });
}

export const busy = ['starting', 'running', 'stopping'];
const defaults = { limit: 3, ueLimit: 2 };
export const defaultStandardsDir = 'docs/standards';
export const agent = job => `Agent · ${job.provider} #${job.id}`;
const live = "('queued','starting','running','stopping','held')";
export const reserved = `EXISTS (SELECT 1 FROM jobs j WHERE j.ticket=tickets.id AND j.status IN ${live})`;
const select = `SELECT j.*,a.channelRoots,t.title,t.priority,t.project,p.phase,p.whole,p.request,p.sequence,c.source AS resumeFrom,v.job AS isolatedJob,
    u.port AS mcpPort,u.building,json_extract(v.data,'$.slotOwner') AS slotOwner,
    json_extract(v.data,'$.dependsOn') AS dependsOn,p.waitCycle,p.continuing,
    (SELECT src.ticket FROM versions src WHERE src.job=json_extract(v.data,'$.repair.job')
       AND src.state='fixing' AND src.project=t.project AND json_extract(src.data,'$.repairTicket')=j.ticket) AS repairOf,
    (j.provider='codex' AND j.engineProfile='unreal' AND v.job IS NOT NULL
      AND json_extract(v.data,'$.buildTool') IS NOT 1) AS legacyBuild
  FROM jobs j JOIN tickets t ON j.ticket=t.id AND t.status!='deleted'
  LEFT JOIN ue_leases u ON u.job=j.id
  LEFT JOIN dispatch_access a ON a.project=t.project
  LEFT JOIN job_phases p ON p.job=j.id LEFT JOIN job_continuations c ON c.job=j.id LEFT JOIN versions v ON v.job=j.id`;

function unpack({ whole, request, isolatedJob, dependsOn, waitCycle, continuing, ...row }) {
  const paths = JSON.parse(row.paths);
  const dynamic = row.phase != null;
  return { ...row, cwd: runtimePath(row.cwd), paths, dependsOn: JSON.parse(dependsOn || '[]'), waitCycle: JSON.parse(waitCycle || '[]'),
    ...(continuing ? { continuing: JSON.parse(continuing) } : {}),
    ...(isolatedJob ? { isolated: true } : {}), ue: !!row.ue, dynamic, exclusive: dynamic ? !!whole : !paths.length,
    standards: JSON.parse(row.standards), request: request ? JSON.parse(request) : null };
}

// All mutations run under the same IMMEDIATE transaction as the ticket itself.
export class Queue {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_engines (
        project INTEGER PRIMARY KEY REFERENCES projects, engine TEXT NOT NULL, engineProfile TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS dispatch_settings (
        project INTEGER PRIMARY KEY REFERENCES projects, cwd TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL, effort TEXT NOT NULL DEFAULT '',
        standardsDir TEXT NOT NULL DEFAULT '${defaultStandardsDir}'
      ) STRICT;
      CREATE TABLE IF NOT EXISTS dispatch_access (
        project INTEGER PRIMARY KEY REFERENCES projects, network INTEGER NOT NULL,
        gitCommit INTEGER NOT NULL, channelRoots TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets,
        revision INTEGER NOT NULL, controlRevision INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL, status TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, cwd TEXT NOT NULL,
        paths TEXT NOT NULL, ue INTEGER NOT NULL, session TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        effort TEXT NOT NULL DEFAULT '', standards TEXT NOT NULL DEFAULT '[]',
        engine TEXT NOT NULL DEFAULT 'auto', engineProfile TEXT NOT NULL DEFAULT 'auto'
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_live_job ON jobs(ticket) WHERE status IN ${live};
      CREATE INDEX IF NOT EXISTS job_deliveries ON jobs(ticket,id) WHERE status='review';
      CREATE TABLE IF NOT EXISTS job_continuations (
        job INTEGER PRIMARY KEY REFERENCES jobs, source INTEGER NOT NULL REFERENCES jobs
      ) STRICT;
      CREATE TABLE IF NOT EXISTS job_git (
        job INTEGER PRIMARY KEY REFERENCES jobs, state TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS job_queue ON jobs(status,id);
      CREATE TABLE IF NOT EXISTS job_phases (
        job INTEGER PRIMARY KEY REFERENCES jobs, phase INTEGER NOT NULL DEFAULT 0,
        whole INTEGER NOT NULL DEFAULT 0, request TEXT, sequence INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS job_log (
        id INTEGER PRIMARY KEY, job INTEGER NOT NULL REFERENCES jobs,
        time INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS job_logs ON job_log(job,id);
      CREATE TABLE IF NOT EXISTS external_writes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL UNIQUE REFERENCES projects,
        kind TEXT NOT NULL, source INTEGER NOT NULL, cwd TEXT NOT NULL, uncertain INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS scheduler (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS dispatch_limits (
        id INTEGER PRIMARY KEY CHECK(id=1), agents INTEGER NOT NULL CHECK(agents BETWEEN 1 AND 32),
        editors INTEGER NOT NULL CHECK(editors BETWEEN 1 AND 16)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ue_leases (
        job INTEGER PRIMARY KEY REFERENCES jobs, port INTEGER NOT NULL UNIQUE CHECK(port BETWEEN 3001 AND 65535),
        building INTEGER NOT NULL DEFAULT 0 CHECK(building IN (0,1))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_ue_build ON ue_leases(building) WHERE building=1;
    `);
    this.versions = new Versions(db);
    this.fileWrites = new Set();
    if (!db.prepare('PRAGMA table_info(jobs)').all().some(c => c.name === 'controlRevision')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN controlRevision INTEGER NOT NULL DEFAULT 1;
        UPDATE jobs SET controlRevision=(SELECT revision FROM tickets WHERE id=jobs.ticket) WHERE status IN ${live};
        INSERT INTO external_writes(project,kind,source,cwd,uncertain)
          SELECT project,'build',MAX(job),json_extract(data,'$.cwd'),1 FROM versions
          WHERE json_extract(data,'$.buildPending')=1 AND json_extract(data,'$.mainBuild.uncertain')=1
          GROUP BY project`);
    }
    this.recycling = new Set();
    // Existing settings and historical jobs keep their previous provider defaults.
    for (const [table, fields] of [
      ['dispatch_settings', { effort: '', standardsDir: defaultStandardsDir }],
      ['jobs', { effort: '', standards: '[]', engine: 'auto', engineProfile: 'auto' }],
      ['job_phases', { waitCycle: '', grantReceipt: '', continuing: '' }],
    ]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      for (const [name, fallback] of Object.entries(fields)) {
        if (!columns.some(col => col.name === name)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT NOT NULL DEFAULT '${fallback}'`);
          if (name === 'continuing') db.exec(`UPDATE job_phases SET continuing=json_extract(request,'$.continuing')
            WHERE json_type(request,'$.continuing')='array'`);
        }
      }
    }
  }

  engine(project) {
    return this.db.prepare('SELECT engine FROM project_engines WHERE project=?').get(project)?.engine ?? 'auto';
  }

  limits() {
    return this.db.prepare('SELECT agents AS "limit",editors AS ueLimit FROM dispatch_limits WHERE id=1').get() ?? { ...defaults };
  }

  saveLimits({ limit, ueLimit, previous }) {
    ensure(Number.isInteger(limit) && limit >= 1 && limit <= 32, 'Agent 并发数须为 1 到 32 的整数', 400);
    ensure(Number.isInteger(ueLimit) && ueLimit >= 1 && ueLimit <= 16, 'UE 通道数须为 1 到 16 的整数', 400);
    const current = this.limits();
    ensure(previous === undefined || (previous?.limit === current.limit && previous?.ueLimit === current.ueLimit),
      '并发设置已更新，请刷新后重试');
    this.db.prepare('INSERT OR REPLACE INTO dispatch_limits VALUES(1,?,?)').run(limit, ueLimit);
  }

  // A held job keeps its lease across restarts until explicitly handed off.
  reservePort(job, port) {
    const row = this.job(job.id);
    ensure(row.status === 'starting' && row.ue && row.phase === job.phase && row.isolated &&
      row.engineProfile === 'unreal', 'UE 授权已变化');
    if (row.mcpPort) return row.mcpPort === port;
    return !!this.db.prepare('INSERT OR IGNORE INTO ue_leases(job,port,building) VALUES(?,?,?)')
      .run(job.id, port, row.legacyBuild).changes;
  }

  buildSlot(job, action) {
    const row = this.job(job.id);
    ensure(row.status === 'running' && row.ue && !row.legacyBuild && row.phase === job.phase && row.mcpPort && row.mcpPort === job.mcpPort,
      '本轮没有 UE 编译授权');
    if (action === 'release') {
      this.db.prepare('UPDATE ue_leases SET building=0 WHERE job=?').run(job.id);
      return false;
    }
    ensure(action === 'acquire', '编译操作无效', 400);
    return !!this.db.prepare(`UPDATE ue_leases SET building=1 WHERE job=? AND NOT EXISTS
      (SELECT 1 FROM ue_leases WHERE building=1 AND job!=?)`).run(job.id, job.id).changes;
  }

  // A new game may have an engine before its first folder is bound.
  saveEngine(project, engine, profile = engineProfile(engine)) {
    this.db.prepare('INSERT OR REPLACE INTO project_engines VALUES(?,?,?)').run(project, engineName(engine), profile);
  }

  settings(project) {
    const settings = this.db.prepare(`SELECT cwd,provider,model,effort,mode,network,gitCommit,standardsDir,
      coalesce(engine,'auto') AS engine,coalesce(engineProfile,'auto') AS engineProfile,
      coalesce(channelRoots,'') AS channelRoots FROM dispatch_settings
      LEFT JOIN dispatch_access USING(project) LEFT JOIN project_engines USING(project)
      WHERE project=?`).get(project);
    // Old queued work keeps its original permissions across a service upgrade.
    if (settings) return { ...settings, cwd: runtimePath(settings.cwd), isolated: !!this.versions.mode(project),
      network: !!settings.network, gitCommit: !!settings.gitCommit };
  }

  save(project, options, { old = this.settings(project), hasManual } = {}) {
    ensure(!this.current().some(job => job.project === project), '请先结束该项目已排队或占用资源的任务');
    if (old?.cwd !== options.cwd || old?.channelRoots !== (options.channelRoots ?? ''))
      ensure(!this.db.prepare('SELECT 1 FROM external_writes WHERE project=?').get(project), '请先结束正在写入工程的对话或编译');
    const { cwd, provider, model, mode, effort = '', standardsDir = defaultStandardsDir } = options;
    const engine = engineName(options.engine === undefined ? this.engine(project) : options.engine);
    const profile = engineProfile(engine, cwd);
    // Old projects already hold the global UE channel. Discovering their
    // .uproject on a preference save does not change any existing grant.
    const detectedUE = old?.cwd === cwd && old?.engine === 'auto' && engine === 'auto' &&
      old?.engineProfile === 'auto' && profile === 'unreal';
    const profileChanged = old?.engineProfile !== profile && !detectedUE;
    if (old && (profileChanged || old.channelRoots !== (options.channelRoots ?? ''))) {
      hasManual ??= this.manual().some(j => j.project === project);
      ensure(!hasManual, '请先结束该项目的手动接单再修改引擎或缓存目录');
    }
    this.versions.configure(project, cwd, !!options.isolated, old, profileChanged);
    this.saveEngine(project, engine, profile);
    this.db.prepare('INSERT OR REPLACE INTO dispatch_settings(project,cwd,provider,model,mode,effort,standardsDir) VALUES(?,?,?,?,?,?,?)')
      .run(project, storedPath(cwd), provider, model, mode, effort, standardsDir);
    this.db.prepare('INSERT OR REPLACE INTO dispatch_access VALUES(?,?,?,?)')
      .run(project, Number(!!options.network), Number(!!options.gitCommit), options.channelRoots ?? '');
  }

  gitState(id) {
    const row = this.db.prepare('SELECT state FROM job_git WHERE job=?').get(id);
    return row && JSON.parse(row.state);
  }

  saveGit(id, state) {
    this.db.prepare('INSERT OR REPLACE INTO job_git VALUES(?,?)').run(id, JSON.stringify(state));
  }

  enqueue(row, options, now) {
    ensure(!this.has(row.id), '该需求已有派发记录，请勿重复启动');
    let { dependsOn } = options;
    if (dependsOn === undefined) dependsOn = options.isolated && row.reopenReason && this.versions.mayDepend(row.id)
      ? this.versions.previousDependencies(row.id) : [];
    ensure(Array.isArray(dependsOn) && dependsOn.length <= 32 && new Set(dependsOn).size === dependsOn.length &&
      dependsOn.every(Number.isSafeInteger), '前置需求须为不重复的需求编号，最多 32 项', 400);
    if (dependsOn.length) {
      ensure(options.isolated && this.versions.mayDepend(row.id), '仅新的独立需求可指定前置需求');
      dependsOn = this.versions.originalDependencies(dependsOn);
      const valid = new Set(this.versions.prerequisites(row.project).map(t => t.id));
      ensure(dependsOn.every(id => id !== row.id && valid.has(id)), '前置需求必须是同项目其他有效需求', 400);
    }
    const { kind, paths, ue, provider, model, effort = '', cwd, standards = [] } = options;
    const { engine = 'auto', engineProfile: saved = 'auto' } = this.settings(row.project) ?? {};
    // Older projects can have no profile row. Detect UE only on new isolated jobs.
    const profile = saved === 'auto' && options.isolated && engineProfile(engine, cwd) === 'unreal' ? 'unreal' : saved;
    const id = this.db.prepare(`INSERT INTO jobs(ticket,revision,kind,status,provider,model,effort,cwd,paths,ue,
        createdAt,updatedAt,standards,engine,engineProfile)
      VALUES(?,?,?,'queued',?,?,?,?,?,?,?,?,?,?,?)`)
      .run(row.id, row.revision + 1, kind, provider, model, effort, storedPath(cwd), JSON.stringify(paths), Number(ue),
        now, now, JSON.stringify(standards), engine, profile).lastInsertRowid;
    this.versions.enlist(id, row, { ...options, dependsOn, engineProfile: profile }, now);
    // Fixed-scope rework cannot replan inside a live session. Reject the
    // cyclic authorization before committing it, preserving both deliveries.
    if (options.isolated && !options.dynamic && kind !== 'history') {
      const fixed = this.current().filter(j => j.project === row.project && !j.dynamic);
      ensure(!assetCycle(fixed, this.versions.allLocks()), '固定范围会造成资产循环等待，请缩小范围或改为动态申请');
    }
    if (options.dynamic) this.db.prepare('INSERT INTO job_phases(job) VALUES(?)').run(id);
    // A new authorization only links to the source. Until the driver confirms
    // the thread, this job has no session of its own (including if cancelled).
    if (options.resumeFrom) {
      this.db.prepare('INSERT INTO job_continuations(job,source) VALUES(?,?)').run(id, options.resumeFrom);
    }
    // Keep an explicit platform choice on this ticket across cancellation,
    // restart and rework. The existing single revision bump covers both writes.
    if (options.assignProvider) this.db.prepare('UPDATE tickets SET provider=? WHERE id=?').run(provider, row.id);
    this.touch(row.id);
    this.log(id, 'status', kind === 'once' ? '单次派发已排队' : '已加入混合调度队列', now);
    if (options.resumeFrom) this.log(id, 'status', `已选择继续上次会话（执行记录 #${options.resumeFrom}）`, now);
  }

  has(ticket) {
    return !!this.db.prepare(`SELECT 1 FROM jobs WHERE ticket=? AND status IN ${live}`).get(ticket);
  }

  job(id) {
    const row = this.db.prepare(select + ' WHERE j.id=?').get(id);
    ensure(row, '找不到执行记录', 404);
    return unpack(row);
  }

  current() {
    return this.db.prepare(select + ` WHERE j.status IN ${live} ORDER BY j.kind='once' DESC,t.priority,j.id`).all().map(unpack);
  }

  history(project, reservations = []) {
    const jobs = this.db.prepare(select + ` WHERE t.project=? AND j.status NOT IN ${live} ORDER BY j.id DESC LIMIT 60`)
      .all(project).map(unpack);
    // A long-blocked delivery still needs its timeline and recovery actions.
    for (const id of reservations) if (!jobs.some(j => j.id === id)) jobs.push(this.job(id));
    return jobs.map(job => {
      const decision = this.reviewEvents(job).at(-1);
      return decision ? { ...job, status: decision.status, updatedAt: decision.time, reason: '' } : job;
    });
  }

  // Only the exact submission being accepted may schedule housekeeping.
  // Never infer permission from an old 'done' ticket or a manual submission.
  accepted(ticket, now) {
    const job = this.db.prepare(`SELECT job FROM events WHERE ticket=? AND action='submit'
      ORDER BY id DESC LIMIT 1`).get(ticket.id)?.job;
    if (!job) return;
    const v = this.versions.get(job);
    if (!v?.task || !legacyChannel(v) || !['merged', 'empty'].includes(v.state) || v.retiredAt || v.cacheCleanup ||
        v.project !== ticket.project || v.space !== this.versions.mode(ticket.project)) return;
    this.versions.edit(v, v.state, { cacheCleanup: { state: 'pending', requestedAt: now } }, now);
  }

  // Follow this delivery only. A reopen ends its review, even if another agent later submits.
  reviewEvents(job) {
    if (job.status !== 'review') return [];
    this.decisions ??= this.db.prepare(`
      SELECT action, createdAt AS time FROM events
      WHERE ticket=? AND action IN ('accept','reopen','submit') AND id > (
        SELECT id FROM events WHERE ticket=? AND action='submit' AND job=?
      ) ORDER BY id LIMIT 2`);
    const decisions = [];
    for (const { action, time } of this.decisions.all(job.ticket, job.ticket, job.id)) {
      if (action === 'submit') break;
      if (action === 'reopen') {
        decisions.push(decisions.length
          ? { time, status: 'reopened', text: '验收后重新打开' }
          : { time, status: 'returned', text: '已退回修改' });
        break;
      }
      decisions.push({ time, status: 'done', text: '验收通过' });
    }
    return decisions;
  }

  // Match the latest actual submission, not the most recent job or the
  // truncated history list. A later manual delivery breaks the link.
  previousDelivery(ticket, { provider, cwd, isolated = false }) {
    this.delivery ??= this.db.prepare(`
      SELECT j.id,j.provider,j.session,e.actor FROM events e
      JOIN jobs j ON j.id=e.job
      WHERE e.id=(SELECT max(id) FROM events WHERE ticket=? AND action='submit')
        AND e.id < (SELECT max(id) FROM events WHERE ticket=e.ticket AND action='reopen')
        AND j.status='review' AND j.cwd IN (?,?) AND j.session!=''
      LIMIT 1`);
    const source = this.delivery.get(ticket, cwd, storedPath(cwd));
    if (source && (provider == null || source.provider === provider) &&
        !!this.versions.get(source.id) === isolated) return source;
  }

  available(project, settings, providers) {
    return this.db.prepare(`SELECT id,title,priority,revision,category,provider,
      EXISTS(SELECT 1 FROM events WHERE ticket=tickets.id AND action='reopen') AS reopened
      FROM tickets WHERE project=? AND status='open' AND provider!='mcp' AND provider NOT LIKE 'mcp.%'
        AND NOT ${reserved} ORDER BY priority,id`)
      .all(project).map(({ reopened, ...ticket }) => {
        if (this.versions.historyDraft(ticket.id)) ticket.historyDraft = true;
        if (settings.isolated) ticket.mayDepend = this.versions.mayDepend(ticket.id);
        if (reopened) {
          if (ticket.mayDepend) ticket.dependsOn = this.versions.originalDependencies(this.versions.previousDependencies(ticket.id));
          // The user can change their selection and then switch back. Only the
          // last actual delivery can offer a session, regardless of later edits.
          const source = this.previousDelivery(ticket.id, { cwd: settings.cwd, isolated: settings.isolated });
          const resume = source && providers.get(source.provider)?.resume;
          ticket.resumeFrom = resume ? source.id : null;
          if (resume) ticket.resumeProvider = source.provider;
        }
        return ticket;
      });
  }

  manual() {
    return this.db.prepare(`SELECT t.id,t.project,t.title,t.agent,t.revision,t.leaseUntil,s.cwd,a.channelRoots,
      coalesce(e.engineProfile,'auto') AS engineProfile FROM tickets t
      LEFT JOIN dispatch_settings s ON s.project=t.project
      LEFT JOIN dispatch_access a ON a.project=t.project LEFT JOIN project_engines e ON e.project=t.project
      WHERE t.status='active' AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.ticket=t.id AND j.status IN ${live})`)
      .all().map(row => ({ ...row, cwd: runtimePath(row.cwd), ticket: row.id, ue: true, paths: [] }));
  }

  capacity(jobs = this.current(), manual = this.manual()) {
    // Physical runners and long-lived reservations have separate limits.
    // Manual, shared-checkout and pre-upgrade jobs retain their existing rules.
    const slots = this.versions.slots();
    const running = jobs.filter(j => busy.includes(j.status) && !j.request);
    const other = manual.filter(j => j.cwd).length;
    const physical = running.length + other;
    const active = slots.size + other + running.filter(j => !j.slotOwner).length;
    // Don't let a new, persistent reservation strand a legacy job that
    // needs to resume before it can release a retained asset.
    const legacyWaiters = jobs.filter(j => j.isolated && !j.slotOwner && (j.request || j.status === 'held')).length;
    const { limit, ueLimit } = this.limits();
    // A reopened input may be needed by every reserved delivery. Only that
    // input can use idle execution capacity beyond the reservation limit.
    const graphs = new Map(), upstream = new Map();
    const needsJob = (downstream, job) => {
      if (!upstream.has(downstream)) {
        if (!graphs.has(job.project)) graphs.set(job.project, this.versions.dependencyGraph(job.project));
        const graph = graphs.get(job.project);
        upstream.set(downstream, upstreamTickets(graph, graph.get(downstream)));
      }
      const inputs = upstream.get(downstream);
      return inputs.has(job.ticket) || inputs.has(job.repairOf);
    };
    function available(job) {
      if (physical >= limit) return false;
      if (!job.slotOwner) return active < limit || (job.isolated && job.status !== 'queued');
      const reservation = slots.get(job.slotOwner);
      if (!reservation) return active + legacyWaiters < limit ||
        (job.status === 'queued' && physical + legacyWaiters < limit && [...slots.values()].some(
          slot => slot.project === job.project && needsJob(slot.ticket, job)));
      // A former owner can continue even when the cap was lowered. Never
      // launch two independent runners against the same reservation.
      return reservation.job === job.id || ['fixing', 'buildFailed'].includes(reservation.stage);
    }
    return { active, physical, limit, ueLimit, slots, available, legacyWaiters, needsJob };
  }

  // Shared checkouts retain unfinished files across a phase switch, even
  // while the driver is offline. Isolated worktrees have their own asset ledger.
  sharedLocks(jobs) {
    const locks = [];
    for (const j of jobs) {
      if (j.isolated || !j.dynamic || j.status === 'queued') continue;
      const paths = this.gitState(j.id)?.pending?.map(([path]) => path) ?? j.continuing ?? [];
      for (const path of paths) locks.push({ project: j.project, cwd: j.cwd, ticket: j.ticket, path });
    }
    return locks;
  }

  // An unresolved UE build keeps its editor channel, but does not own
  // the global verification queue for unrelated engines.
  buildBusy() {
    return !!this.db.prepare("SELECT 1 FROM external_writes WHERE kind='build'").get();
  }

  writeBusy({ cwd, channelRoots, engineProfile }, editor = false) {
    return (editor && legacyChannel({ engineProfile }) && this.buildBusy()) ||
      chatConflict({ cwd, ue: editor, channelRoots }, this.writeFolders());
  }

  // File tools recheck only the requested path at the instant of the write.
  // An isolated task's private checkout never grants write access to main.
  canWriteChat(project, cwd, path, ownWrite = null) {
    const target = path ? cwd + '/' + path : cwd;
    const docs = path && /^docs\//i.test(path);
    if (!docs && this.versions.hasBranch(project)) return false;
    const lane = this.versions.lane();
    if (lane?.project === project) {
      if (!docs) return false;
      if (lane.state === 'publishing' &&
          !(lane.plan?.delta ?? lane.files)?.every(file => !overlap(key(file), key(path)))) return false;
    } else if (lane && chatConflict({ cwd: lane.cwd, ue: true, channelRoots: lane.channelRoots }, [target])) return false;
    if (this.fileWrites.has(project) && !(docs && this.versions.buildLane?.project === project)) return false;
    if (chatConflict({ cwd: target }, this.writeFolders(docs ? project : null, ownWrite))) return false;
    if (this.versions.locks(project).some(l => !path || overlap(key(path), key(l.path)))) return false;
    const jobs = this.current();
    return !this.manual().some(j => j.cwd && chatConflict(j, [target])) &&
      !this.sharedLocks(jobs).some(l => overlap(key(target), key(l.cwd + '/' + l.path))) &&
      !jobs.some(j => {
        if (j.status === 'queued' || j.request) return false;
        // Even a whole-branch grant writes to its own checkout. Only its
        // shared editor roots and the asset locks above can overlap docs/.
        const privateBranch = docs && j.isolated && j.project === project;
        return chatConflict(privateBranch ? { ...j, exclusive: false } : j, [target]);
      });
  }

  manualConflict(project) {
    const settings = this.settings(project);
    if (!settings) return '';
    if (this.writeBusy(settings, true)) return '对话或编译仍占用工程，请稍后接单';
    if (this.fileWrites.has(project)) return '正在写入人工变更，请稍后接单';
    if (this.versions.startBarriers(project).length) return '请先完成主工程合入与编译';
    const lane = this.versions.lane();
    const request = { project, ...settings, exclusive: true, paths: [], ue: true };
    if (lane && sameChannel(request, lane)) return `验证工作区正在使用 ${channelLabel(request)}（#${lane.ticket}）`;
    if (this.versions.locks(project).length) return '仍有待合入的资产锁，请先处理交付';
    const jobs = this.current(), manual = this.manual();
    if (assetBlockers(request, this.sharedLocks(jobs)).length)
      return '共享工程有未交付的文件，请等待任务完成或移交';
    const occupied = jobs.filter(j => j.status !== 'queued' && !j.request).concat(manual.filter(m => m.cwd));
    for (const other of occupied) {
      const reason = conflict(request, other);
      if (reason) return `${reason}（#${other.ticket}），手动接单需要独占工程及 ${channelLabel(request)}`;
    }
    const { active, limit } = this.capacity(jobs, manual);
    if (active >= limit) return '执行名额已满';
    return '';
  }

  // Record ownership before spawning. A crashed host cannot attest that
  // child processes have exited, even if it never received their last reply.
  holdWrite(project, kind, source, cwd) {
    return this.db.prepare('INSERT INTO external_writes(project,kind,source,cwd) VALUES(?,?,?,?)')
      .run(project, kind, source, storedPath(cwd)).lastInsertRowid;
  }

  finishWrite(id, uncertain = false) {
    this.db.prepare(uncertain ? 'UPDATE external_writes SET uncertain=1 WHERE id=?'
      : 'DELETE FROM external_writes WHERE id=?').run(id);
  }

  writeFolders(docsProject = null, ownWrite = null) {
    return this.db.prepare(`SELECT cwd,channelRoots FROM external_writes
      LEFT JOIN dispatch_access ON dispatch_access.project=external_writes.project AND kind='build'
      WHERE id IS NOT ? AND (external_writes.project IS NOT ? OR kind!='build' OR uncertain=1)`)
      .all(ownWrite, docsProject).flatMap(w => [runtimePath(w.cwd), ...(w.channelRoots ? w.channelRoots.split('\n') : [])]);
  }

  uncertainWrites(project) {
    return this.db.prepare('SELECT id,kind,source FROM external_writes WHERE project=? AND uncertain=1').all(project);
  }

  owner(start) {
    if (!start) {
      this.db.prepare('DELETE FROM scheduler WHERE pid=?').run(process.pid);
      return;
    }
    const old = this.db.prepare('SELECT pid FROM scheduler').get();
    if (old) {
      let alive = true;
      try { process.kill(old.pid, 0); }
      catch (error) { alive = error.code !== 'ESRCH'; }
      ensure(!alive, '该数据库已有调度服务，请勿同时启动两个实例');
    }
    this.db.prepare('INSERT OR REPLACE INTO scheduler VALUES(1,?)').run(process.pid);
    this.db.exec('UPDATE external_writes SET uncertain=1');
  }

  bumpControl(id) {
    this.db.prepare('UPDATE jobs SET controlRevision=controlRevision+1 WHERE id=?').run(id);
  }

  update(job, status, reason, now, session = job.session) {
    const result = this.db.prepare(`UPDATE jobs SET status=?,reason=?,updatedAt=?,session=?,controlRevision=controlRevision+1 WHERE id=? AND status=?`)
      .run(status, reason, now, session, job.id, job.status);
    ensure(result.changes, '任务状态已变化，请刷新');
    const acquired = status === 'starting' ? this.versions.reserve(job, now) : undefined;
    if (job.dynamic && ['running','failed','canceled','review','handed'].includes(status))
      this.db.prepare("UPDATE job_phases SET grantReceipt='' WHERE job=? AND grantReceipt!=''").run(job.id);
    if (['failed', 'handed', 'canceled'].includes(status)) this.versions.closeJob(job, status, now);
    if (['review', 'failed', 'handed', 'canceled'].includes(status)) {
      if (job.dynamic) this.db.prepare("UPDATE job_phases SET waitCycle='',continuing='' WHERE job=?").run(job.id);
      this.db.prepare('DELETE FROM ue_leases WHERE job=?').run(job.id);
      this.db.prepare('DELETE FROM job_git WHERE job=?').run(job.id);
    }
    if (job.request && status !== 'running') {
      this.db.prepare('UPDATE job_phases SET request=NULL,sequence=NULL WHERE job=?').run(job.id);
    }
    this.touch(job.ticket);
    this.log(job.id, 'status', reason || (status === 'running' ? '执行器已连接' : status), now);
    return acquired;
  }

  // A completed phase has no running driver. Never hold one scarce resource while
  // waiting to acquire another. The next set is granted all at once.
  release(job, now, request = null) {
    if (!job.dynamic) return;
    this.db.prepare('DELETE FROM ue_leases WHERE job=?').run(job.id);
    const held = scopeLabel(job);
    if (held) this.log(job.id, 'resource', '已释放 ' + held, now);
    // A withdrawn request or a scheduler-initiated read-only replan does not
    // release renewed files. Only the next explicit scope or completion does.
    if (request && !job.isolated && !this.gitState(job.id)) {
      const previous = job.paths.length ? job.paths : job.continuing ?? [];
      const continuing = new Set(request.exclusive ? job.continuing : []);
      for (const path of request.paths) {
        if (job.exclusive) continuing.add(path);
        else for (const old of previous) {
          if (overlap(key(old), key(path))) continuing.add(old.length > path.length ? old : path);
        }
      }
      this.db.prepare('UPDATE job_phases SET continuing=? WHERE job=?')
        .run(continuing.size ? JSON.stringify([...continuing]) : '', job.id);
    }
    const order = request && this.log(job.id, 'resource',
      '申请 ' + (scopeLabel(request, job) || '只读阶段') + ' · ' + request.reason, now);
    this.db.prepare("UPDATE jobs SET paths='[]', ue=0, reason='' WHERE id=?").run(job.id);
    this.db.prepare("UPDATE job_phases SET whole=0,grantReceipt='',request=?,sequence=? WHERE job=?")
      .run(request ? JSON.stringify(request) : null, order, job.id);
    this.bumpControl(job.id);
    this.touch(job.ticket);
  }

  grant(job, now) {
    const { paths, exclusive, ue } = job.request;
    this.db.prepare('UPDATE jobs SET paths=?,ue=? WHERE id=?').run(JSON.stringify(paths), Number(ue), job.id);
    this.db.prepare("UPDATE job_phases SET whole=?,phase=phase+1,request=NULL,sequence=NULL,waitCycle=? WHERE job=?")
      .run(Number(exclusive), job.request.replan ? JSON.stringify(job.waitCycle) : '', job.id);
    const acquired = this.update({ ...job, ...job.request }, 'starting', '准备继续原会话', now);
    this.log(job.id, 'resource', '已批准 ' + (scopeLabel(job.request, job) || '只读阶段'), now);
    if (acquired?.length) return this.saveGrant({ job: job.id, ticket: job.ticket, project: job.project,
      phase: job.phase + 1, updated: this.versions.get(job.id).updated, since: now, acquired });
  }

  saveGrant(grant) {
    this.db.prepare('UPDATE job_phases SET grantReceipt=? WHERE job=?').run(JSON.stringify(grant), grant.job);
    return grant;
  }

  pendingGrant(id) {
    const saved = this.db.prepare('SELECT grantReceipt FROM job_phases WHERE job=?').get(id)?.grantReceipt;
    return saved && JSON.parse(saved);
  }

  // Called before release(), only on a verified pre-launch sync failure.
  // Never interpret the presence of a path in an error message as approval.
  releaseSyncReservations(job, grant, now, verifiedClean, interrupted = false) {
    if (!grant || grant.job !== job.id || grant.phase !== job.phase || grant.ticket !== job.ticket ||
        grant.project !== job.project || !Array.isArray(grant.acquired) ||
        !Array.isArray(verifiedClean) || !verifiedClean.length) return [];
    const current = this.job(job.id);
    if (!current.isolated || !current.dynamic || current.phase !== grant.phase ||
        current.status !== (interrupted ? 'held' : 'starting') || current.request || current.exclusive ||
        JSON.stringify(this.pendingGrant(job.id)) !== JSON.stringify(grant)) return [];
    const paths = this.versions.releaseSyncReservations(current, grant, this.gitState(job.id), verifiedClean);
    if (paths.length) this.log(job.id, 'resource', '执行前已释放本轮未修改的资产预留：' + paths.join('、'), now);
    return paths;
  }

  touch(ticket) {
    this.db.prepare('UPDATE tickets SET revision=revision+1 WHERE id=?').run(ticket);
  }

  log(id, kind, text, now) {
    // A late driver message must not move a closed job's completion time.
    this.db.prepare(`UPDATE jobs SET updatedAt=? WHERE id=? AND status IN ${live}`).run(now, id);
    return this.db.prepare('INSERT INTO job_log(job,time,kind,text) VALUES(?,?,?,?)')
      .run(id, now, kind, text.slice(0, 20000)).lastInsertRowid;
  }

  events(id) {
    const decisions = this.reviewEvents(this.job(id));
    const events = this.db.prepare('SELECT time,kind,text FROM job_log WHERE job=? ORDER BY id DESC LIMIT ?')
      .all(id, 300 - decisions.length).reverse();
    // Post-acceptance cache receipts can follow a decision in the same job.
    return events.concat(decisions.map(({ time, text }) => ({ time, kind: 'status', text })))
      .sort((a, b) => a.time - b.time);
  }
}

function scopeLabel(scope, job = scope) {
  const { exclusive, paths, ue } = scope;
  return [exclusive ? '整个工程' : paths.join('、'), ue && channelLabel(job)].filter(Boolean).join(' + ');
}
