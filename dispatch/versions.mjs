import { randomBytes } from 'node:crypto';
import { asset, key, overlap, readOnly } from './resources.mjs';

function demand(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { status: 409, safe: true });
}

export const laneStates = ['loading', 'testing', 'checking'];
export const busyVersions = ['preparing', ...laneStates, 'publishing'];
const closed = "('merged','abandoned','superseded','empty','canceled')";
export const managed = id => `EXISTS (SELECT 1 FROM versions v WHERE v.ticket=${id} AND v.state NOT IN ${closed})
  OR EXISTS (SELECT 1 FROM repairs r JOIN versions v ON v.job=r.source
    WHERE r.ticket=${id} AND v.state='fixing')`;

function decode(row) {
  if (!row) return;
  const { data, ...columns } = row;
  return { ...columns, ...JSON.parse(data) };
}

// This ledger is part of the existing SQLite transaction. No model can supply
// a filesystem root, a branch name, a session ID or its own approval receipt.
export class Versions {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS isolation (
        project INTEGER PRIMARY KEY REFERENCES projects, space TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS versions (
        job INTEGER PRIMARY KEY REFERENCES jobs, ticket INTEGER NOT NULL REFERENCES tickets,
        project INTEGER NOT NULL REFERENCES projects, state TEXT NOT NULL,
        updated INTEGER NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS versions_by_ticket ON versions(ticket,job);
      CREATE INDEX IF NOT EXISTS versions_by_project ON versions(project,state);
      CREATE INDEX IF NOT EXISTS pending_cache_cleanup ON versions(job)
        WHERE json_extract(data,'$.cacheCleanup.state')='pending';
      CREATE TABLE IF NOT EXISTS asset_locks (
        project INTEGER NOT NULL REFERENCES projects, pathKey TEXT NOT NULL, path TEXT NOT NULL,
        ticket INTEGER NOT NULL REFERENCES tickets, since INTEGER NOT NULL,
        PRIMARY KEY(project,pathKey)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS repairs (
        ticket INTEGER PRIMARY KEY REFERENCES tickets, source INTEGER NOT NULL UNIQUE REFERENCES versions(job)
      ) STRICT;
    `);
  }

  mode(project) {
    return this.db.prepare('SELECT space FROM isolation WHERE project=?').get(project)?.space;
  }

  configure(project, cwd, isolated, old, profileChanged) {
    const active = this.mode(project);
    if (old?.cwd !== cwd || !!active !== isolated || profileChanged) {
      demand(!this.db.prepare(`SELECT 1 FROM versions WHERE project=? AND state NOT IN ${closed}`).get(project),
        '仍有独立工作区的待处理交付，请先合入或明确撤回');
    }
    for (const row of this.db.prepare(`SELECT s.cwd,i.space FROM dispatch_settings s
        LEFT JOIN isolation i USING(project) WHERE s.project!=?`).all(project)) {
      demand(!((isolated || row.space) && overlap(key(cwd), key(row.cwd))),
        '隔离工程不能与其他项目重复绑定或互相嵌套');
    }
    if (!isolated || old?.cwd !== cwd) this.db.prepare('DELETE FROM isolation WHERE project=?').run(project);
    if (isolated && (!active || old?.cwd !== cwd)) this.db.prepare('INSERT INTO isolation VALUES(?,?)')
      .run(project, randomBytes(8).toString('hex'));
  }

  get(job) {
    return decode(this.db.prepare('SELECT * FROM versions WHERE job=?').get(job));
  }

  latest(ticket) {
    return decode(this.db.prepare(`SELECT * FROM versions WHERE ticket=? AND state NOT IN ${closed}
      ORDER BY job DESC LIMIT 1`).get(ticket));
  }

  list(project) {
    return this.db.prepare(`SELECT * FROM versions WHERE project=? AND state NOT IN ${closed}
      UNION ALL SELECT * FROM (SELECT v.* FROM versions v JOIN tickets t ON t.id=v.ticket
      WHERE v.project=? AND t.status!='deleted' AND v.state IN ('merged','abandoned','canceled','empty')
      AND json_extract(v.data,'$.task.path') IS NOT NULL
      ORDER BY v.updated DESC,v.job DESC LIMIT 24) ORDER BY updated DESC,job DESC`).all(project, project).map(decode);
  }

  lane() {
    return decode(this.db.prepare(`SELECT v.*,a.channelRoots FROM versions v
      LEFT JOIN dispatch_access a ON a.project=v.project
      WHERE state IN ('loading','testing','checking','publishing')`).get());
  }

  attached(path) {
    return this.db.prepare(`SELECT 1 FROM versions WHERE state NOT IN ${closed} AND
      (json_extract(data,'$.task.path')=? OR json_extract(data,'$.previous.path')=?) LIMIT 1`).get(path, path);
  }

  retired(path, now) {
    this.db.prepare(`UPDATE versions SET data=json_set(data,'$.retiredAt',?),updated=max(updated+1,?)
      WHERE json_extract(data,'$.task.path')=? AND state IN ${closed}`).run(now, now, path);
  }

  next(now = Date.now()) {
    return decode(this.db.prepare(`SELECT * FROM versions WHERE state='waiting'
      AND COALESCE(json_extract(data,'$.retryAt'),0)<=? ORDER BY updated,job LIMIT 1`).get(now));
  }

  pendingCaches(now = Date.now()) {
    return this.db.prepare(`SELECT job,project FROM versions
      WHERE json_extract(data,'$.cacheCleanup.state')='pending'
        AND COALESCE(json_extract(data,'$.cacheCleanup.retryAt'),0)<=? ORDER BY job`).all(now);
  }

  repairSource(ticket) {
    return decode(this.db.prepare(`SELECT v.* FROM repairs r JOIN versions v ON v.job=r.source
      WHERE r.ticket=? AND v.state='fixing'`).get(ticket));
  }

  edit(v, state, patch, now) {
    const { job, project, ticket, state: prior, updated, ...data } = v;
    const revision = Math.max(now, updated + 1);
    const changed = this.db.prepare('UPDATE versions SET state=?,updated=?,data=? WHERE job=? AND state=? AND updated=?')
      .run(state, revision, JSON.stringify({ ...data, ...patch }), job, prior, updated);
    demand(changed.changes, '交付状态已更新，请刷新');
    return this.get(job);
  }

  enlist(job, ticket, config, now) {
    const project = ticket.project;
    const space = this.mode(project);
    if (!space) return;
    const prior = this.latest(ticket.id);
    demand(!prior || prior.state === 'returned', '请先处理上一份交付');
    const source = this.repairSource(ticket.id);
    const repair = source && { job: source.job, ticket: source.ticket, target: source.plan.target,
      incoming: source.tip, base: source.plan.base, seed: source.plan.candidate,
      conflicts: source.plan.conflicts, files: source.files, sources: source.sources };
    const data = { cwd: config.cwd, engineProfile: config.engineProfile, space, parent: prior?.job, repair, files: prior?.files ?? [] };
    if (prior?.tip) data.previous = { ...prior.task, head: prior.tip };
    if (prior) this.edit(prior, 'superseded', {}, now);
    this.db.prepare("INSERT INTO versions VALUES(?,?,?,'editing',?,?)")
      .run(job, ticket.id, project, now, JSON.stringify(data));
  }

  closeJob(job, status, now) {
    const v = this.get(job.id);
    if (v?.state !== 'editing') return;
    this.edit(v, 'canceled', { reason: status }, now);
    if (v.parent) {
      const prior = this.get(v.parent);
      this.edit(prior, 'returned', {}, now);
      this.keep(job.ticket, prior.files);
    } else this.keep(job.ticket, []);
  }

  locks(project) {
    return this.db.prepare('SELECT path,ticket,since FROM asset_locks WHERE project=? ORDER BY since,path').all(project);
  }

  lockOwner(project, file) {
    return this.db.prepare('SELECT ticket FROM asset_locks WHERE project=? AND pathKey=?').get(project, key(file))?.ticket;
  }

  keep(ticket, files) {
    const wanted = new Set(files.filter(asset).map(key));
    const remove = this.db.prepare('DELETE FROM asset_locks WHERE ticket=? AND pathKey=?');
    for (const { pathKey } of this.db.prepare('SELECT pathKey FROM asset_locks WHERE ticket=?').all(ticket)) {
      if (!wanted.has(pathKey)) remove.run(ticket, pathKey);
    }
  }

  reserve(job, now) {
    if (!job.isolated || readOnly(job)) return;
    for (const path of job.paths.filter(asset)) {
      const owner = this.lockOwner(job.project, path);
      demand(!owner || owner === job.ticket, '二进制资产仍由其他需求持有');
      this.db.prepare('INSERT OR IGNORE INTO asset_locks VALUES(?,?,?,?,?)')
        .run(job.project, key(path), path, job.ticket, now);
    }
  }

  allLocks() {
    return this.db.prepare('SELECT project,ticket,path FROM asset_locks').all();
  }

  guard(ticket, action, now) {
    const v = this.latest(ticket);
    const repair = this.repairSource(ticket);
    if (v?.state === 'publishing') demand(false, '合入期间请稍后再操作');
    if (action === 'claim' || action === 'delete') demand(!v && !repair, '该需求有关联的独立工作区，请从工程与版本处理');
    if (action === 'accept') demand(!v && !repair, '交付尚未合入，请在「工程与版本」查看进度');
    if (action === 'reopen' && v) {
      demand(!busyVersions.includes(v.state) && v.state !== 'fixing', '请先结束验证或处理关联的合并需求');
      this.edit(v, 'returned', { reason: '已退回，下一轮沿用原任务分支', evidence: null }, now);
    }
  }

  recover(now) {
    for (const row of this.db.prepare("SELECT * FROM versions WHERE state IN ('preparing','testing','checking','loading','publishing')").all()) {
      const v = decode(row);
      const state = v.state === 'preparing' ? 'waiting' : v.state === 'publishing' ? 'passed' : 'testing';
      this.edit(v, state, { reason: '服务中断，请核对进程及版本再继续', interrupted: true }, now);
    }
  }
}

export function assetWait(job, locks) {
  if (!job.isolated || readOnly(job)) return '';
  const other = locks.find(lock => lock.project === job.project && lock.ticket !== job.ticket &&
    (job.exclusive || job.paths.some(p => overlap(key(p), key(lock.path)))));
  return other ? '资产保留至合入 · 等待 #' + other.ticket + ' 释放 ' + other.path : '';
}
