import { randomBytes } from 'node:crypto';
import { asset, key, overlap, readOnly, sharedWrites } from './resources.mjs';
import { runtimePath, storedPath, versionPaths } from './paths.mjs';

function demand(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { status: 409, safe: true });
}

export const laneStates = ['loading', 'testing', 'checking'];
export const busyVersions = ['preparing', ...laneStates, 'publishing'];
const closed = "('merged','abandoned','superseded','empty','canceled')";
const pendingBuild = "json_extract(data,'$.buildPending')=1";
const pendingPublication = `state NOT IN ${closed} AND (state='publishing'
  OR (state='passed' AND json_extract(data,'$.interrupted')=1)
  OR json_extract(data,'$.plan.externalHead') IS NOT NULL)`;
// Keep the latest round tied to both the installation's isolation space
// and the actual submission. A manual resubmission has no Git receipt here.
const currentRound = `v.job=(SELECT max(job) FROM versions WHERE ticket=t.id)
  AND json_extract(v.data,'$.space')=(SELECT space FROM isolation WHERE project=t.project)
  AND json_extract(v.data,'$.undoneBy') IS NULL
  AND v.job=(SELECT job FROM events WHERE ticket=t.id AND action='submit' ORDER BY id DESC LIMIT 1)`;
// Undo/redo tickets describe a transition, not a durable prerequisite. Its
// effective result belongs to the original ticket, including after a redo.
const ordinaryTicket = `NOT EXISTS (SELECT 1 FROM history_drafts WHERE ticket=t.id)
  AND NOT EXISTS (SELECT 1 FROM versions h WHERE h.ticket=t.id AND json_extract(h.data,'$.operation') IS NOT NULL)`;
// Open tickets can be dispatched later. A manual claim or submission has no
// isolated revision to verify, and repair tickets are represented by the source.
const eligible = `t.status!='deleted' AND t.provider!='mcp' AND t.provider NOT LIKE 'mcp.%'
  AND ${ordinaryTicket} AND NOT EXISTS (SELECT 1 FROM repairs WHERE ticket=t.id)
  AND (t.status='open' OR EXISTS (SELECT 1 FROM versions v WHERE v.ticket=t.id AND (
    (t.status='active' AND v.state='editing') OR (t.status IN ('review','done')
      AND ${currentRound} AND v.state NOT IN ('abandoned','canceled')
      AND (v.state!='empty' OR json_extract(v.data,'$.task.head') IS NOT NULL)))))`;
const outstanding = `(state NOT IN ${closed} OR ${pendingBuild})`;
export const managed = id => `EXISTS (SELECT 1 FROM versions v WHERE v.ticket=${id} AND ${outstanding})
  OR EXISTS (SELECT 1 FROM history_drafts h WHERE h.ticket=${id})
  OR EXISTS (SELECT 1 FROM repairs r JOIN versions v ON v.job=r.source
    WHERE r.ticket=${id} AND v.state='fixing')`;

// Use the same transitive inputs for cycle checks and for resuming upstream work.
export function upstreamTickets(graph, dependencies) {
  const inputs = new Set(dependencies);
  for (const id of inputs) for (const parent of graph.get(id) ?? []) inputs.add(parent);
  return inputs;
}

function decode(row) {
  if (!row) return;
  const { data, ...columns } = row;
  return { ...columns, ...versionPaths(JSON.parse(data), runtimePath) };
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
      CREATE TABLE IF NOT EXISTS workspace_retention (
        project INTEGER PRIMARY KEY REFERENCES projects, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        days INTEGER NOT NULL CHECK(days BETWEEN 0 AND 3650)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS history_drafts (
        ticket INTEGER PRIMARY KEY REFERENCES tickets, data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS draft_source ON history_drafts(json_extract(data,'$.operation.ticket'));
      CREATE INDEX IF NOT EXISTS pending_reversals ON versions(json_extract(data,'$.operation.ticket'))
        WHERE state NOT IN ${closed};
      CREATE INDEX IF NOT EXISTS restored_deliveries ON versions(json_extract(data,'$.operation.ticket'),job)
        WHERE state='merged' AND json_extract(data,'$.operation.kind')='redo';
      CREATE INDEX IF NOT EXISTS pending_cache_cleanup ON versions(job)
        WHERE json_extract(data,'$.cacheCleanup.state')='pending';
      CREATE INDEX IF NOT EXISTS pending_main_build ON versions(project,ticket) WHERE ${pendingBuild};
      CREATE INDEX IF NOT EXISTS outstanding_deliveries ON versions(job) WHERE state NOT IN ${closed};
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

  retention(project) {
    const row = this.db.prepare('SELECT enabled,days FROM workspace_retention WHERE project=?').get(project);
    return row ? { autoRecycle: !!row.enabled, retentionDays: row.days } : { autoRecycle: true, retentionDays: 3 };
  }

  saveRetention(project, { autoRecycle, retentionDays, previous }) {
    demand(typeof autoRecycle === 'boolean' && Number.isInteger(retentionDays) && retentionDays >= 0 &&
      retentionDays <= 3650, '工作区保留天数须为 0 到 3650 的整数');
    const current = this.retention(project);
    demand(previous === undefined || (previous?.autoRecycle === current.autoRecycle &&
      previous?.retentionDays === current.retentionDays), '回收设置已更新，请刷新后重试');
    this.db.prepare('INSERT OR REPLACE INTO workspace_retention VALUES(?,?,?)').run(project, +autoRecycle, retentionDays);
  }

  // The delivery ledger, including retired checkouts, is independent of the
  // abbreviated list shown on the live integration dashboard.
  merged(project) {
    return this.db.prepare(`SELECT v.* FROM versions v JOIN tickets t ON t.id=v.ticket JOIN isolation i ON i.project=v.project
      WHERE v.project=? AND v.state='merged' AND t.status!='deleted' AND json_extract(v.data,'$.space')=i.space
      ORDER BY v.job DESC`).all(project).map(decode);
  }

  pendingOperation(ticket) {
    return decode(this.db.prepare(`SELECT * FROM versions WHERE state NOT IN ${closed}
      AND json_extract(data,'$.operation.ticket')=? LIMIT 1`).get(ticket));
  }

  historyDraft(ticket) {
    const row = this.db.prepare('SELECT data FROM history_drafts WHERE ticket=?').get(ticket);
    return row && versionPaths(JSON.parse(row.data), runtimePath);
  }

  draftFor(source) {
    return this.db.prepare(`SELECT h.ticket FROM history_drafts h JOIN tickets t ON t.id=h.ticket
      WHERE t.status='open' AND json_extract(h.data,'$.operation.ticket')=?`).get(source);
  }

  configure(project, cwd, isolated, old, profileChanged) {
    const active = this.mode(project);
    if (old?.cwd !== cwd || !!active !== isolated || profileChanged) {
      demand(!this.db.prepare(`SELECT 1 FROM versions WHERE project=? AND ${outstanding}`).get(project),
        '仍有独立工作区的待处理交付，请先完成合入和编译或明确撤回');
    }
    for (const row of this.db.prepare(`SELECT s.cwd,i.space FROM dispatch_settings s
        LEFT JOIN isolation i USING(project) WHERE s.project!=?`).all(project)) {
      demand(!((isolated || row.space) && overlap(key(cwd), key(runtimePath(row.cwd)))),
        '隔离工程不能与其他项目重复绑定或互相嵌套');
    }
    if (!isolated || old?.cwd !== cwd) this.db.prepare('DELETE FROM isolation WHERE project=?').run(project);
    if (isolated && (!active || old?.cwd !== cwd)) this.db.prepare('INSERT INTO isolation VALUES(?,?)')
      .run(project, randomBytes(8).toString('hex'));
  }

  get(job) {
    return decode(this.db.prepare('SELECT * FROM versions WHERE job=?').get(job));
  }

  // A fresh queue entry has no checkout yet. Requeued work, coordination
  // and pending deliveries retain their branch until integration or withdrawal.
  hasBranch(project) {
    return !!this.db.prepare(`SELECT 1 FROM versions v JOIN jobs j ON j.id=v.job
      WHERE v.project=? AND v.state NOT IN ${closed} AND (v.state!='editing'
        OR j.status!='queued' OR json_extract(v.data,'$.parent') IS NOT NULL)
      LIMIT 1`).get(project);
  }

  latest(ticket) {
    return decode(this.db.prepare(`SELECT * FROM versions WHERE ticket=? AND state NOT IN ${closed}
      ORDER BY job DESC LIMIT 1`).get(ticket));
  }

  list(project) {
    return this.db.prepare(`SELECT * FROM versions WHERE project=? AND ${outstanding}
      UNION ALL SELECT * FROM (SELECT v.* FROM versions v JOIN tickets t ON t.id=v.ticket
      WHERE v.project=? AND t.status!='deleted' AND v.state IN ('merged','abandoned','canceled','empty')
      AND json_extract(v.data,'$.buildPending') IS NOT 1
      AND json_extract(v.data,'$.task.path') IS NOT NULL
      ORDER BY v.updated DESC,v.job DESC LIMIT 24) ORDER BY updated DESC,job DESC`).all(project, project).map(decode);
  }

  lane() {
    return this.buildLane ?? decode(this.db.prepare(`SELECT v.*,a.channelRoots FROM versions v
      LEFT JOIN dispatch_access a ON a.project=v.project
      WHERE state IN ('loading','testing','checking','publishing')`).get());
  }

  pendingBuilds(project) {
    return this.db.prepare(`SELECT * FROM versions WHERE project=? AND ${pendingBuild} ORDER BY job`)
      .all(project).map(decode);
  }

  // Git may already have advanced while the build or its receipt is still pending.
  startBarriers(project) {
    return this.db.prepare(`SELECT ticket FROM versions WHERE project=?
      AND ((${pendingPublication}) OR ${pendingBuild}) ORDER BY job`)
      .all(project).map(row => row.ticket);
  }

  failedBuild(ticket) {
    return this.db.prepare(`SELECT job,state,json_extract(data,'$.slotOwner') AS slotOwner
      FROM versions WHERE ticket=? AND ${pendingBuild} ORDER BY job DESC LIMIT 1`).get(ticket);
  }

  // A slot is derived from the same transactional records as the delivery.
  // Only newly dispatched work has an owner. Queuing alone never takes a slot.
  slots() {
    const rows = this.db.prepare(`WITH pending AS (
      SELECT job,project,ticket,state,json_extract(data,'$.slotOwner') AS owner,
        json_extract(data,'$.carrySlot') AS carry FROM versions WHERE ${outstanding}
    )
    SELECT v.owner,v.job,v.project,p.name AS projectName,v.ticket,t.title,
      CASE WHEN v.state='merged' THEN 'buildFailed'
           WHEN v.state!='editing' THEN v.state
           WHEN j.status='queued' THEN 'returned'
           WHEN j.status='held' THEN 'held'
           WHEN f.request IS NOT NULL THEN 'resources' ELSE 'running' END AS stage
    FROM pending v JOIN tickets t ON t.id=v.ticket JOIN projects p ON p.id=v.project
      JOIN jobs j ON j.id=v.job LEFT JOIN job_phases f ON f.job=v.job
    WHERE v.owner IS NOT NULL AND (v.state!='editing' OR j.status IN ('starting','running','stopping','held')
      OR (j.status='queued' AND v.carry=1)) ORDER BY v.job`).all();
    // A coordination job and its original delivery share one reservation.
    return new Map(rows.map(({ owner, ...slot }) => [owner, slot]));
  }

  attached(path) {
    return this.db.prepare(`SELECT 1 FROM versions WHERE state NOT IN ${closed} AND
      (json_extract(data,'$.task.path') IN (?,?) OR json_extract(data,'$.previous.path') IN (?,?)) LIMIT 1`)
      .get(path, storedPath(path), path, storedPath(path));
  }

  retired(path, now) {
    this.db.prepare(`UPDATE versions SET data=json_set(data,'$.retiredAt',?),updated=max(updated+1,?)
      WHERE json_extract(data,'$.task.path') IN (?,?) AND state IN ${closed}`).run(now, now, path, storedPath(path));
  }

  next(now = Date.now(), integrating = null) {
    // A no-change check can restore a dependency without advancing Git.
    // Only these blocked deliveries are retried without a new HEAD.
    const candidates = this.db.prepare(`SELECT * FROM versions v
      WHERE ((state='waiting' AND COALESCE(json_extract(data,'$.retryAt'),0)<=?)
        OR (state='blocked' AND json_extract(data,'$.awaitingInputs')=1))
      AND project IS NOT ?
      AND NOT EXISTS (SELECT 1 FROM versions p WHERE p.project=v.project AND p.state='publishing')
      ORDER BY updated,job`);
    const cache = new Map();
    for (const row of candidates.iterate(now, integrating)) {
      const v = decode(row);
      if (!v.awaitingInputs || v.dependsOn.every(id => this.prerequisite(id, cache))) return v;
    }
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

  mayDepend(ticket) {
    return !this.latest(ticket) && !this.failedBuild(ticket) && !this.repairSource(ticket) && !this.historyDraft(ticket);
  }

  prerequisites(project) {
    return this.db.prepare(`SELECT t.id,t.title,t.status FROM tickets t
      WHERE t.project=? AND ${eligible} ORDER BY t.id DESC`).all(project);
  }

  // New work uses the original ticket. Existing jobs keep the IDs in their
  // receipts and follow the same original through prerequisite() below.
  originalDependencies(ids) {
    if (!ids.length) return ids;
    this.sourceIds ??= this.db.prepare(`SELECT coalesce(v.ticket,d.value) AS id
      FROM json_each(?) d LEFT JOIN repairs r ON r.ticket=d.value
      LEFT JOIN versions v ON v.job=r.source AND v.state IN ('fixing','merged')`);
    return [...new Set(this.sourceIds.all(JSON.stringify(ids)).map(row => row.id))];
  }

  previousDependencies(ticket) {
    // A canceled attempt is not a delivery. A later manual submission, on
    // the other hand, breaks the link just as it does for session resumption.
    this.previousInputs ??= this.db.prepare(`SELECT json_extract(v.data,'$.dependsOn') AS deps
      FROM versions v JOIN isolation i ON i.project=v.project
      WHERE v.job=(SELECT job FROM events WHERE ticket=? AND action='submit' ORDER BY id DESC LIMIT 1)
        AND json_extract(v.data,'$.space')=i.space AND v.state IN ('empty','merged','abandoned')`);
    return JSON.parse(this.previousInputs.get(ticket)?.deps ?? '[]');
  }

  invalidPrerequisite(ticket) {
    const [id] = this.originalDependencies([ticket]);
    this.inputStatus ??= this.db.prepare(`SELECT t.status,${eligible} AS eligible,
        (SELECT state FROM versions WHERE ticket=t.id ORDER BY job DESC LIMIT 1) AS state
      FROM tickets t WHERE t.id=?`);
    const row = this.inputStatus.get(id);
    if (!row || row.status === 'deleted') return '前置需求 #' + id + ' 已删除，请取消排队并调整前置需求';
    if (!row.eligible) return '前置需求 #' + id + ' 没有可用的独立交付，请恢复交付或取消排队并调整前置需求';
    if (row.state === 'empty' && ['review','done'].includes(row.status))
      return '请核对前置需求 #' + id + ' 的上游交付及验证结果';
    return '';
  }

  // A repair inherits its source's dependencies even before dispatch. A
  // no-change review continues to rely on the revisions it verified.
  dependencyGraph(project) {
    const rows = this.db.prepare(`SELECT v.ticket,json_extract(v.data,'$.dependsOn') deps,r.ticket AS repair,
        json_extract(v.data,'$.repair.ticket') AS original
      FROM versions v JOIN tickets t ON t.id=v.ticket LEFT JOIN repairs r ON r.source=v.job AND v.state='fixing'
      WHERE v.project=? AND ((v.state NOT IN ${closed} AND (deps IS NOT NULL OR repair IS NOT NULL OR original IS NOT NULL))
        OR (((v.state='empty' AND deps IS NOT NULL) OR (v.state='merged' AND original IS NOT NULL))
          AND t.status IN ('review','done') AND ${currentRound}))`).all(project);
    const graph = new Map();
    for (const row of rows) {
      graph.set(row.ticket, row.original ? [row.original] : JSON.parse(row.deps ?? '[]'));
      if (row.repair) graph.set(row.repair, [row.ticket]);
    }
    return graph;
  }

  prerequisite(ticket, cache = new Map()) {
    if (cache.has(ticket)) return cache.get(ticket);
    cache.set(ticket, undefined);
    const row = this.db.prepare(`SELECT v.job,v.state,json_extract(v.data,'$.repair.ticket') AS original
      FROM versions v JOIN tickets t ON t.id=v.ticket
      WHERE t.id=? AND ${ordinaryTicket} AND ${currentRound}
        AND t.status IN ('review','done') AND v.state IN ('merged','empty')`).get(ticket);
    if (!row || this.failedBuild(ticket)) return;
    let receipt;
    if (row.original) {
      const source = this.prerequisite(row.original, cache);
      if (source) receipt = { ...source, ticket };
    } else if (row.state === 'empty') {
      const v = this.get(row.job);
      if (v.task?.head && this.validReview(v, v.verified, cache)) {
        receipt = { ticket, branch: v.task.targetBranch, commitId: v.task.head };
      }
    } else receipt = this.mergedReceipt(ticket, row.job);
    cache.set(ticket, receipt);
    return receipt;
  }

  reviewInputs(v, cache = new Map()) {
    const inputs = (v.dependsOn ?? []).map(id => this.prerequisite(id, cache) ?? { ticket: id });
    if (!v.task?.targetBranch) return inputs;
    // Reopening a merged ticket for QA does not replace the code it tested.
    const previous = this.db.prepare(`SELECT job FROM versions WHERE ticket=? AND job<? AND state='merged'
      AND json_extract(data,'$.space')=? AND json_extract(data,'$.task.targetBranch')=?
      ORDER BY job DESC LIMIT 1`).get(v.ticket, v.job, v.space, v.task.targetBranch);
    // A diagnostic round can report no changes against its own failed build.
    // failedBuild() still gates acceptance and use by every other ticket.
    if (previous) inputs.push(this.mergedReceipt(v.ticket, previous.job, { allowPendingBuild: true }) ?? { ticket: v.ticket });
    return inputs;
  }

  validReview(v, verified, cache) {
    const inputs = this.reviewInputs(v, cache);
    // Old reviews did not store the ancestry check. Only an exact baseline
    // proves an input without having to launch Git from this transaction.
    if (!verified) return inputs.every(r => r.commitId && r.commitId === v.task?.head && r.branch === v.task.targetBranch);
    return inputs.every(r => r.commitId) && JSON.stringify(inputs) === JSON.stringify(verified);
  }

  mergedReceipt(ticket, job, { allowPendingBuild = false } = {}) {
    // A repair and its source share a commit. Only the source receives undo records.
    const last = this.db.prepare(`SELECT s.job,s.ticket,json_extract(s.data,'$.task.targetBranch') branch,
        json_extract(s.data,'$.merged') AS commitId
      FROM versions v JOIN versions s ON s.job=coalesce(json_extract(v.data,'$.repair.job'),v.job)
      WHERE v.job=? AND s.state='merged' AND json_extract(s.data,'$.undoneBy') IS NULL
        AND (? OR json_extract(s.data,'$.buildPending') IS NOT 1)`).get(job, +allowPendingBuild);
    if (!last?.commitId) return;
    // An undo can reach Git before its SQLite receipt marks the original as undone.
    if (this.db.prepare(`SELECT 1 FROM versions WHERE ${pendingPublication}
      AND json_extract(data,'$.operation.kind')='undo'
      AND json_extract(data,'$.operation.ticket')=? LIMIT 1`).get(last.ticket)) return;
    // After a redo, the original commit is also an ancestor of the undone state.
    const redo = this.db.prepare(`SELECT json_extract(data,'$.merged') AS commitId, ${pendingBuild} AS building
      FROM versions WHERE state='merged' AND json_extract(data,'$.operation.kind')='redo'
        AND json_extract(data,'$.operation.ticket')=? AND EXISTS (
          SELECT 1 FROM json_each(versions.data,'$.operation.jobs') WHERE value=?)
      ORDER BY job DESC LIMIT 1`).get(last.ticket, last.job);
    if (!redo?.building) return { ticket, branch: last.branch, commitId: redo?.commitId ?? last.commitId };
  }

  satisfied(ticket) {
    return !!this.prerequisite(ticket);
  }

  edit(v, state, patch, now) {
    const { job, project, ticket, state: prior, updated, ...data } = v;
    const revision = Math.max(now, updated + 1);
    const changed = this.db.prepare('UPDATE versions SET state=?,updated=?,data=? WHERE job=? AND state=? AND updated=?')
      .run(state, revision, JSON.stringify(versionPaths({ ...data, ...patch }, storedPath)), job, prior, updated);
    demand(changed.changes, '交付状态已更新，请刷新');
    return this.get(job);
  }

  enlist(job, ticket, config, now) {
    const project = ticket.project;
    const space = this.mode(project);
    const draft = this.historyDraft(ticket.id);
    if (draft) {
      const { operation } = draft;
      demand(space && draft.space === space && draft.cwd === config.cwd && !this.pendingOperation(operation.ticket) &&
        this.db.prepare("SELECT 1 FROM tickets WHERE project=? AND id=? AND status='done'").get(project, operation.ticket) &&
        operation.jobs.every(id => {
          const v = this.get(id);
          return v?.ticket === operation.ticket && v.state === 'merged' &&
            (operation.kind === 'redo' ? v.undoneBy === operation.undo : !v.undoneBy);
        }), '原需求或工程已变化，请重新预览并创建协调需求');
    }
    if (!space) return;
    const prior = this.latest(ticket.id);
    demand(!prior || prior.state === 'returned', '请先处理上一份交付');
    const source = this.repairSource(ticket.id);
    const repair = source && { job: source.job, ticket: source.ticket, targetBranch: source.task.targetBranch, target: source.plan.target,
      incoming: source.tip, base: source.plan.base, seed: source.plan.candidate,
      conflicts: source.plan.conflicts, files: source.files, sources: source.sources };
    const data = { cwd: config.cwd, engineProfile: config.engineProfile, space, parent: prior?.job, repair, files: prior?.files ?? [] };
    const dependsOn = prior?.dependsOn ?? source?.dependsOn ?? config.dependsOn;
    if (dependsOn?.length) {
      const inputs = upstreamTickets(this.dependencyGraph(project), dependsOn);
      demand(!inputs.has(ticket.id), '前置需求形成循环，请调整依赖关系');
      data.dependsOn = dependsOn;
    }
    if (config.kind !== 'history') {
      data.slotOwner = prior?.slotOwner ?? source?.slotOwner ?? this.failedBuild(ticket.id)?.slotOwner ?? ticket.id;
      // A failed repair build is recorded on both tickets. Only one of
      // them may reopen the shared pipeline at a time, including phase waits.
      if (!source) demand(!this.db.prepare(`SELECT 1 FROM versions WHERE state NOT IN ${closed}
        AND ticket!=? AND json_extract(data,'$.slotOwner')=? LIMIT 1`).get(ticket.id, data.slotOwner),
        '关联需求正在使用同一 Agent 名额返工，请先处理该需求');
      // Superseding a returned delivery must not free its slot while requeued.
      if (prior?.slotOwner) data.carrySlot = true;
    }
    if (draft) Object.assign(data, { operation: draft.operation, manualOnly: true });
    // Codex restores the original thread's tool list on resume. A pre-upgrade
    // thread cannot acquire a new tool, even when continued on a new job.
    if (config.provider === 'codex' && config.engineProfile === 'unreal') {
      data.buildTool = !config.resumeFrom || this.get(config.resumeFrom)?.buildTool === true;
    }
    if (prior?.tip) data.previous = { ...prior.task, head: prior.tip };
    if (prior) this.edit(prior, 'superseded', {}, now);
    this.db.prepare("INSERT INTO versions VALUES(?,?,?,'editing',?,?)")
      .run(job, ticket.id, project, now, JSON.stringify(versionPaths(data, storedPath)));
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
    const acquired = [];
    for (const path of job.paths.filter(asset)) {
      const owner = this.lockOwner(job.project, path);
      // Borrow the frozen source's existing row. Only its joint publication
      // or withdrawal can release it, never the lifetime of a repair phase.
      if (owner && owner === job.repairOf && this.repairSource(job.ticket)?.ticket === owner) continue;
      demand(!owner || owner === job.ticket, '二进制资产仍由其他需求持有');
      const insert = this.db.prepare('INSERT OR IGNORE INTO asset_locks VALUES(?,?,?,?,?)')
        .run(job.project, key(path), path, job.ticket, now);
      // A repeated grant can include files already reserved by this ticket.
      // Keep the identity of just the rows created by this call.
      if (insert.changes) acquired.push({ path, rowid: insert.lastInsertRowid });
    }
    return acquired;
  }

  releaseSyncReservations(job, grant, last, verifiedClean) {
    const v = this.get(job.id);
    if (v?.state !== 'editing' || v.updated !== grant.updated || v.project !== job.project ||
        v.ticket !== job.ticket || v.space !== this.mode(job.project) || v.cwd !== job.cwd ||
        !v.task?.head || !v.task.name || !Array.isArray(v.files) ||
        !last?.base || last.phase !== (grant.opened ? job.phase : job.phase - 1) ||
        last.base.head !== v.task.head || last.base.branch !== v.task.name ||
        !Array.isArray(last.assets) || !Array.isArray(last.pending)) return [];
    const keep = [...v.files, ...last.assets, ...last.pending.map(pair => Array.isArray(pair) && pair[0])];
    if (!keep.every(path => typeof path === 'string' && path)) return [];
    const retained = keep.map(key);
    const remove = this.db.prepare(`DELETE FROM asset_locks
      WHERE project=? AND ticket=? AND rowid=? AND pathKey=? AND path=? AND since=?`);
    const released = [];
    for (const { path, rowid } of grant.acquired) {
      if (!job.paths.includes(path) || !verifiedClean.includes(path) ||
          retained.some(other => overlap(key(path), other))) continue;
      if (remove.run(job.project, job.ticket, rowid, key(path), path, grant.since).changes)
        released.push(path);
    }
    return released;
  }

  allLocks() {
    return this.db.prepare('SELECT project,ticket,path FROM asset_locks').all();
  }

  guard(ticket, action, now) {
    const v = this.latest(ticket);
    const repair = this.repairSource(ticket);
    if (v?.state === 'publishing') demand(false, '合入期间请稍后再操作');
    if (['accept', 'claim', 'delete'].includes(action)) {
      demand(!this.failedBuild(ticket), '主工程编译尚未成功，请在「工程与版本」重试编译');
    }
    if (action === 'claim') demand(!this.historyDraft(ticket), '撤销或恢复协调需求须由控制中心分派');
    if (action === 'delete') demand(!this.db.prepare(`SELECT 1 FROM versions u JOIN versions s
      ON json_extract(s.data,'$.undoneBy')=u.job WHERE u.ticket=? LIMIT 1`).get(ticket),
      '仍有需求依赖这份撤销记录，请先恢复改动');
    if (action === 'claim' || action === 'delete') demand(!v && !repair, '该需求有关联的独立工作区，请从工程与版本处理');
    if (action === 'accept') {
      demand(!v && !repair, '交付尚未合入，请在「工程与版本」查看进度');
      const review = decode(this.db.prepare(`SELECT * FROM versions WHERE job=(
        SELECT job FROM events WHERE ticket=? AND action='submit' ORDER BY id DESC LIMIT 1)
        AND state='empty'`).get(ticket));
      demand(!review || this.validReview(review, review.verified), '前置需求或历史交付已变化，请退回后重新验证');
    }
    if (action === 'reopen' && v) {
      demand(!v.plan?.externalHead && (v.state !== 'passed' || !v.interrupted), '请先核对上次合入，重试合入或重新组合');
      demand(!v.operation, '撤销或恢复请在工程与版本中验证或撤回交付');
      demand(!busyVersions.includes(v.state) && v.state !== 'fixing', '请先结束验证或处理关联的合并需求');
      this.edit(v, 'returned', { reason: '已退回，下一轮沿用原任务分支', evidence: null }, now);
    }
    if (action === 'reopen') {
      demand(!this.pendingOperation(ticket), '请先合入或撤回关联的撤销或恢复交付');
      this.guardInputs(ticket);
    }
  }

  // A recovery can still need the original inputs after Git advanced. Reopening
  // one would strand both jobs behind the unresolved publication's barrier.
  guardInputs(ticket) {
    const busy = this.db.prepare(`WITH RECURSIVE inputs(ticket) AS (
      SELECT d.value FROM versions v JOIN jobs j ON j.id=v.job, json_each(v.data,'$.dependsOn') d
        WHERE v.project=(SELECT project FROM tickets WHERE id=?)
          AND ((${pendingPublication}) OR (v.state='editing' AND j.status='starting'))
      UNION
      SELECT d.value FROM inputs i JOIN tickets t ON t.id=i.ticket JOIN versions v ON v.ticket=t.id,
        json_each(v.data,'$.dependsOn') d
        WHERE v.state='empty' AND t.status IN ('review','done') AND ${currentRound}
      UNION
      SELECT json_extract(v.data,'$.repair.ticket') FROM inputs i JOIN tickets t ON t.id=i.ticket
        JOIN versions v ON v.ticket=t.id WHERE v.state='merged' AND json_extract(v.data,'$.repair.job') IS NOT NULL
          AND t.status IN ('review','done') AND ${currentRound}
    ) SELECT 1 FROM inputs WHERE ticket=? LIMIT 1`).get(ticket, ticket);
    demand(!busy, '后续需求正在启动或合入，请完成版本核对后再操作前置需求');
  }

  recover(now) {
    this.db.exec(`UPDATE versions AS v SET data=json_set(data,'$.repair.targetBranch',
      (SELECT json_extract(p.data,'$.task.targetBranch') FROM versions p WHERE p.job=json_extract(v.data,'$.repair.job')))
      WHERE state NOT IN ${closed} AND json_extract(data,'$.repair.job') IS NOT NULL
        AND json_extract(data,'$.repair.targetBranch') IS NULL`);
    for (const row of this.db.prepare("SELECT * FROM versions WHERE state='reversing'").all()) {
      this.edit(decode(row), 'blocked', { reason: '创建反向工作区时服务中断，请核对后撤回并重新预览' }, now);
    }
    for (const row of this.db.prepare("SELECT * FROM versions WHERE state IN ('preparing','testing','checking','loading','publishing')").all()) {
      const v = decode(row);
      const state = v.state === 'preparing' ? 'waiting' : v.state === 'publishing' ? 'passed' : 'testing';
      this.edit(v, state, { reason: '服务中断，请核对进程及版本再继续', interrupted: true }, now);
    }
  }
}

export function assetBlockers(job, locks) {
  if (readOnly(job)) return [];
  const roots = sharedWrites(job);
  return locks.filter(lock => {
    if (lock.ticket === job.ticket) return false;
    if (lock.cwd) return roots.some(root => overlap(root, key(lock.cwd + '/' + lock.path)));
    return job.isolated && lock.project === job.project && lock.ticket !== job.repairOf &&
      (job.exclusive || job.paths.some(p => overlap(key(p), key(lock.path))));
  });
}

export function assetWait(job, locks) {
  const [other] = assetBlockers(job, locks);
  if (other?.cwd) return '共享文件等待交付 · 等待 #' + other.ticket + ' 释放 ' + other.path;
  return other ? '资产保留至合入 · 等待 #' + other.ticket + ' 释放 ' + other.path : '';
}
