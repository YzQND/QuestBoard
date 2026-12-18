import { Versions } from './versions.mjs';
import { conflict } from './resources.mjs';
import { channelLabel, engineName, engineProfile, legacyChannel, sameChannel } from './engines.mjs';

export function ensure(condition, message, status = 409) {
  if (!condition) throw Object.assign(new Error(message), { status });
}

export const busy = ['starting', 'running', 'stopping'];
export const LIMIT = 3;
export const defaultStandardsDir = 'docs/standards';
export const agent = job => `Agent · ${job.provider} #${job.id}`;
const live = "('queued','starting','running','stopping','held')";
export const reserved = `EXISTS (SELECT 1 FROM jobs j WHERE j.ticket=tickets.id AND j.status IN ${live})`;
const select = `SELECT j.*,a.channelRoots,t.title,t.priority,t.project,p.phase,p.whole,p.request,p.sequence,c.source AS resumeFrom,v.job AS isolatedJob
  FROM jobs j JOIN tickets t ON j.ticket=t.id AND t.status!='deleted'
  LEFT JOIN dispatch_access a ON a.project=t.project
  LEFT JOIN job_phases p ON p.job=j.id LEFT JOIN job_continuations c ON c.job=j.id LEFT JOIN versions v ON v.job=j.id`;

function unpack({ whole, request, isolatedJob, ...row }) {
  const paths = JSON.parse(row.paths);
  const dynamic = row.phase != null;
  return { ...row, paths, ...(isolatedJob ? { isolated: true } : {}), ue: !!row.ue, dynamic, exclusive: dynamic ? !!whole : !paths.length,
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
        revision INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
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
      CREATE TABLE IF NOT EXISTS scheduler (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL) STRICT;
    `);
    this.versions = new Versions(db);
    this.fileWrites = new Set();
    // Existing settings and historical jobs keep their previous provider defaults.
    for (const [table, fields] of [
      ['dispatch_settings', { effort: '', standardsDir: defaultStandardsDir }],
      ['jobs', { effort: '', standards: '[]', engine: 'auto', engineProfile: 'auto' }],
    ]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      for (const [name, fallback] of Object.entries(fields)) {
        if (!columns.some(col => col.name === name)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT NOT NULL DEFAULT '${fallback}'`);
        }
      }
    }
  }

  engine(project) {
    return this.db.prepare('SELECT engine FROM project_engines WHERE project=?').get(project)?.engine ?? 'auto';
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
    if (settings) return { ...settings, isolated: !!this.versions.mode(project), network: !!settings.network, gitCommit: !!settings.gitCommit };
  }

  save(project, options) {
    ensure(!this.current().some(job => job.project === project), '请先结束该项目已排队或占用资源的任务');
    const { cwd, provider, model, mode, effort = '', standardsDir = defaultStandardsDir } = options;
    const old = this.settings(project);
    const engine = engineName(options.engine === undefined ? this.engine(project) : options.engine);
    const profile = engineProfile(engine, cwd);
    // Old projects already hold the global UE channel. Discovering their
    // .uproject on a preference save does not change any existing grant.
    const detectedUE = old?.cwd === cwd && old?.engine === 'auto' && engine === 'auto' &&
      old?.engineProfile === 'auto' && profile === 'unreal';
    const profileChanged = old?.engineProfile !== profile && !detectedUE;
    if (old && (profileChanged || old.channelRoots !== (options.channelRoots ?? ''))) {
      ensure(!this.manual().some(j => j.project === project), '请先结束该项目的手动接单再修改引擎或缓存目录');
    }
    this.versions.configure(project, cwd, !!options.isolated, old, profileChanged);
    this.saveEngine(project, engine, profile);
    this.db.prepare('INSERT OR REPLACE INTO dispatch_settings(project,cwd,provider,model,mode,effort,standardsDir) VALUES(?,?,?,?,?,?,?)')
      .run(project, cwd, provider, model, mode, effort, standardsDir);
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
    const { kind, paths, ue, provider, model, effort = '', cwd, standards = [] } = options;
    const { engine = 'auto', engineProfile = 'auto' } = this.settings(row.project) ?? {};
    const id = this.db.prepare(`INSERT INTO jobs(ticket,revision,kind,status,provider,model,effort,cwd,paths,ue,
        createdAt,updatedAt,standards,engine,engineProfile)
      VALUES(?,?,?,'queued',?,?,?,?,?,?,?,?,?,?,?)`)
      .run(row.id, row.revision + 1, kind, provider, model, effort, cwd, JSON.stringify(paths), Number(ue),
        now, now, JSON.stringify(standards), engine, engineProfile).lastInsertRowid;
    this.versions.enlist(id, row, { ...options, engineProfile }, now);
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

  history(project) {
    return this.db.prepare(select + ` WHERE t.project=? AND j.status NOT IN ${live} ORDER BY j.id DESC LIMIT 60`)
      .all(project).map(row => {
        const job = unpack(row);
        const decision = this.reviewEvents(job).at(-1);
        return decision ? { ...job, status: decision.status, updatedAt: decision.time, reason: '' } : job;
      });
  }

  // Only the exact submission being accepted may schedule housekeeping.
  // Never infer permission from an old 'done' ticket or a manual submission.
  accepted(ticket, now) {
    const job = this.db.prepare(`SELECT j.id,j.provider FROM jobs j JOIN events e
      ON j.ticket=e.ticket AND j.updatedAt=e.createdAt
      WHERE e.id=(SELECT max(id) FROM events WHERE ticket=? AND action='submit')
        AND j.status='review' AND e.actor=? ORDER BY j.id DESC LIMIT 1`).get(ticket.id, ticket.agent);
    if (!job || ticket.agent !== agent(job)) return;
    const v = this.versions.get(job.id);
    if (!v?.task || !legacyChannel(v) || !['merged', 'empty'].includes(v.state) || v.retiredAt || v.cacheCleanup ||
        v.project !== ticket.project || v.space !== this.versions.mode(ticket.project)) return;
    this.versions.edit(v, v.state, { cacheCleanup: { state: 'pending', requestedAt: now } }, now);
  }

  // The submit event and final job update share a transaction and timestamp.
  // Follow this delivery only. A reopen ends its review, even if another agent later submits.
  reviewEvents(job) {
    if (job.status !== 'review') return [];
    this.decisions ??= this.db.prepare(`
      SELECT action, createdAt AS time FROM events
      WHERE ticket=? AND action IN ('accept','reopen','submit') AND id > (
        SELECT id FROM events WHERE ticket=? AND action='submit' AND actor=? AND createdAt=?
        ORDER BY id LIMIT 1
      ) ORDER BY id LIMIT 2`);
    const decisions = [];
    for (const { action, time } of this.decisions.all(job.ticket, job.ticket, agent(job), job.updatedAt)) {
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
      JOIN jobs j ON j.ticket=e.ticket AND j.updatedAt=e.createdAt
      WHERE e.id=(SELECT max(id) FROM events WHERE ticket=? AND action='submit')
        AND e.id < (SELECT max(id) FROM events WHERE ticket=e.ticket AND action='reopen')
        AND j.status='review' AND j.cwd=? AND j.session!=''
        AND e.actor='Agent · ' || j.provider || ' #' || j.id
      ORDER BY j.id DESC LIMIT 1`);
    const source = this.delivery.get(ticket, cwd);
    if (source && (provider == null || source.provider === provider) &&
        !!this.versions.get(source.id) === isolated) return source;
  }

  available(project, settings, providers) {
    return this.db.prepare(`SELECT id,title,priority,revision,category,provider,
      EXISTS(SELECT 1 FROM events WHERE ticket=tickets.id AND action='reopen') AS reopened
      FROM tickets WHERE project=? AND status='open' AND provider!='mcp' AND provider NOT LIKE 'mcp.%'
        AND NOT ${reserved} ORDER BY priority,id`)
      .all(project).map(({ reopened, ...ticket }) => {
        if (reopened) {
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
    return this.db.prepare(`SELECT t.id,t.project,t.title,t.agent,s.cwd,a.channelRoots,
      coalesce(e.engineProfile,'auto') AS engineProfile FROM tickets t
      LEFT JOIN dispatch_settings s ON s.project=t.project
      LEFT JOIN dispatch_access a ON a.project=t.project LEFT JOIN project_engines e ON e.project=t.project
      WHERE t.status='active' AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.ticket=t.id AND j.status IN ${live})`)
      .all().map(row => ({ ...row, ticket: row.id, ue: true, paths: [] }));
  }

  manualConflict(project) {
    const settings = this.settings(project);
    if (!settings) return '';
    if (this.fileWrites.has(project)) return '正在写入人工变更，请稍后接单';
    const lane = this.versions.lane();
    const request = { project, ...settings, exclusive: true, paths: [], ue: true };
    if (lane && sameChannel(request, lane)) return `验证工作区正在使用 ${channelLabel(request)}（#${lane.ticket}）`;
    if (this.versions.locks(project).length) return '仍有待合入的资产锁，请先处理交付';
    const occupied = this.current().filter(j => j.status !== 'queued' && !j.request).concat(this.manual().filter(m => m.cwd));
    for (const other of occupied) {
      const reason = conflict(request, other);
      if (reason) return `${reason}（#${other.ticket}），手动接单需要独占工程及 ${channelLabel(request)}`;
    }
    if (occupied.filter(j => j.status !== 'held').length >= LIMIT) return '执行名额已满';
    return '';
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
  }

  update(job, status, reason, now, session = job.session) {
    const result = this.db.prepare(`UPDATE jobs SET status=?,reason=?,updatedAt=?,session=? WHERE id=? AND status=?`)
      .run(status, reason, now, session, job.id, job.status);
    ensure(result.changes, '任务状态已变化，请刷新');
    if (status === 'starting') this.versions.reserve(job, now);
    if (['failed', 'handed', 'canceled'].includes(status)) this.versions.closeJob(job, status, now);
    if (['review', 'failed', 'handed', 'canceled'].includes(status)) {
      this.db.prepare('DELETE FROM job_git WHERE job=?').run(job.id);
    }
    if (job.request && status !== 'running') {
      this.db.prepare('UPDATE job_phases SET request=NULL,sequence=NULL WHERE job=?').run(job.id);
    }
    this.touch(job.ticket);
    this.log(job.id, 'status', reason || (status === 'running' ? '执行器已连接' : status), now);
  }

  // A completed phase has no running driver. Never hold one scarce resource while
  // waiting to acquire another. The next set is granted all at once.
  release(job, now, request = null) {
    if (!job.dynamic) return;
    const held = scopeLabel(job);
    if (held) this.log(job.id, 'resource', '已释放 ' + held, now);
    const order = request && this.log(job.id, 'resource',
      '申请 ' + (scopeLabel(request, job) || '只读阶段') + ' · ' + request.reason, now);
    this.db.prepare("UPDATE jobs SET paths='[]', ue=0, reason='' WHERE id=?").run(job.id);
    this.db.prepare('UPDATE job_phases SET whole=0,request=?,sequence=? WHERE job=?')
      .run(request ? JSON.stringify(request) : null, order, job.id);
    this.touch(job.ticket);
  }

  grant(job, now) {
    const { paths, exclusive, ue } = job.request;
    this.db.prepare('UPDATE jobs SET paths=?,ue=? WHERE id=?').run(JSON.stringify(paths), Number(ue), job.id);
    this.db.prepare('UPDATE job_phases SET whole=?,phase=phase+1,request=NULL,sequence=NULL WHERE job=?')
      .run(Number(exclusive), job.id);
    this.update({ ...job, ...job.request }, 'starting', '准备继续原会话', now);
    this.log(job.id, 'resource', '已批准 ' + (scopeLabel(job.request, job) || '只读阶段'), now);
  }

  touch(ticket) {
    this.db.prepare('UPDATE tickets SET revision=revision+1 WHERE id=?').run(ticket);
  }

  log(id, kind, text, now) {
    this.db.prepare('UPDATE jobs SET updatedAt=? WHERE id=?').run(now, id);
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
