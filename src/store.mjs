import { createHash, randomBytes } from 'node:crypto';
import { ChatHistory } from './chat-history.mjs';
import { DatabaseSync } from 'node:sqlite';
import { managed } from '../dispatch/versions.mjs';
import { Queue, reserved, agent } from '../dispatch/queue.mjs';
import { engineProfile } from '../dispatch/engines.mjs';
import { key } from '../dispatch/resources.mjs';
import { runtimePath } from '../dispatch/paths.mjs';

const LEASE = 60 * 60 * 1000;
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const STATUSES = ['open', 'active', 'review', 'done'];

function requireThat(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

function idOf(value) {
  requireThat(
    (typeof value === 'number' || typeof value === 'string') &&
      /^[1-9]\d*$/.test(value) &&
      Number.isSafeInteger(Number(value)),
    '编号无效',
  );
  return Number(value);
}

function field(value, label, max = 20000, required = true) {
  if (!required && value === undefined) return '';
  requireThat(typeof value === 'string' && !value.includes('\0'), `${label}格式无效`);
  const text = value.trim();
  requireThat(!required || text, `请填写${label}`);
  requireThat(text.length <= max, `${label}不能超过 ${max} 个字符`);
  return text;
}

function priorityOf(value) {
  requireThat(PRIORITIES.includes(value), '优先级应为 P0 到 P3');
  return value;
}

function tokenDigest(token) {
  return createHash('sha256').update(token).digest('hex');
}

function providerId(id = '') {
  requireThat(typeof id === 'string' && (!id || /^(?:mcp\.)?[a-z][a-z0-9_-]{0,31}$/.test(id)),
    '执行平台无效');
  return id;
}

export function brief(body, existing = {}) {
  const values = { category: '其他', priority: 'P2', ...existing, ...body };
  return [
    field(values.title, '标题', 160),
    field(values.description, '需求描述'),
    field(values.acceptance, '验收标准', 20000, false),
    field(values.category, '分类', 32),
    priorityOf(values.priority),
    providerId(values.provider),
  ];
}

// Never select the lease token into a ticket, including on detail and event reads.
const TICKET = `
  SELECT t.id, project, t.provider, title, description, acceptance, category, priority, status,
         creator, agent, leaseUntil, createdAt, updatedAt, result, verification, revision,
         (SELECT json_object('chat',chat,'turn',turn,'suggested',json(suggested))
          FROM chat_links JOIN chat_turns ON turn=chat_turns.id WHERE ticket=t.id) AS origin,
         (SELECT lang FROM project_setup WHERE ticket=t.id) AS setupLang,
         CASE WHEN t.status='open' THEN (${managed('t.id')}) END AS manualBlocked,
         CASE WHEN t.status='review' THEN (${managed('t.id')}) END AS pendingIntegration,
         (SELECT text FROM events WHERE ticket=t.id AND action='reopen'
          ORDER BY id DESC LIMIT 1) AS reopenReason,
         (SELECT j.status FROM jobs j WHERE j.ticket=t.id AND j.status IN
          ('queued','starting','running','stopping','held')) AS dispatchStatus,
         (SELECT count(*) FROM events WHERE ticket=t.id AND action='comment') AS commentCount,
         (SELECT count(*) FROM images WHERE ticket=t.id) AS imageCount,
         (SELECT json_group_array(json_object('id', id, 'name', name))
            FROM images WHERE ticket=t.id AND event IS NULL) AS images
  FROM tickets t WHERE t.status!='deleted'`;
const EVENTS = `
  SELECT e.id, actor, action, text, verification, createdAt,
         (SELECT json_group_array(json_object('id', id, 'name', name))
            FROM images WHERE ticket=e.ticket AND event=e.id) AS images
  FROM events e WHERE ticket=? ORDER BY e.id`;

function withImages({ manualBlocked, pendingIntegration, setupLang, origin, ...row }) {
  return { ...row, ...(origin && { origin: JSON.parse(origin) }), ...(setupLang ? { kind: 'setup', lang: setupLang } : {}),
    ...(manualBlocked ? { manualBlocked: true } : {}),
    ...(pendingIntegration != null ? { pendingIntegration: !!pendingIntegration } : {}),
    images: JSON.parse(row.images) };
}

export class Store {
  #db;
  #now;
  #queue;

  constructor(dbPath, now = Date.now) {
    this.#now = now;
    this.#db = new DatabaseSync(dbPath, { timeout: 5000 });
    this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
    // The scheduler and CLI can open the same old database concurrently.
    // Inspect, alter and backfill the schema under a single writer lock.
    this.#transaction(() => this.#initialize());
  }

  #initialize() {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tickets (
        id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects,
        title TEXT NOT NULL, description TEXT NOT NULL, acceptance TEXT NOT NULL,
        category TEXT NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
        creator TEXT NOT NULL, agent TEXT NOT NULL DEFAULT '', token TEXT, leaseUntil INTEGER,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        result TEXT NOT NULL DEFAULT '', verification TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS project_setup (
        ticket INTEGER PRIMARY KEY REFERENCES tickets, lang TEXT NOT NULL CHECK(lang IN ('zh','en'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets,
        actor TEXT NOT NULL, action TEXT NOT NULL, text TEXT NOT NULL,
        verification TEXT NOT NULL, createdAt INTEGER NOT NULL, job INTEGER REFERENCES jobs
      ) STRICT;
      CREATE TABLE IF NOT EXISTS images (
        id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets,
        event INTEGER REFERENCES events, name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS queue ON tickets(project,status,priority,createdAt);
      CREATE INDEX IF NOT EXISTS leases ON tickets(leaseUntil) WHERE status='active';
      CREATE INDEX IF NOT EXISTS history ON events(ticket,action);
      CREATE INDEX IF NOT EXISTS attachments ON images(ticket,event);
    `);
    if (!this.#sql('PRAGMA table_info(tickets)').all().some(c => c.name === 'provider')) {
      this.#db.exec("ALTER TABLE tickets ADD COLUMN provider TEXT NOT NULL DEFAULT ''");
    }
    this.#queue = new Queue(this.#db);
    // Legacy installations linked reviews by display name and timestamp.
    // Backfill only unambiguous pairs. Manual submissions keep a NULL job.
    if (!this.#sql('PRAGMA table_info(events)').all().some(c => c.name === 'job')) {
      this.#db.exec(`
        ALTER TABLE events ADD COLUMN job INTEGER REFERENCES jobs;
        UPDATE events SET job=matched.job FROM (
          SELECT j.id AS job,min(e.id) AS event FROM jobs j JOIN events e
            ON e.ticket=j.ticket AND e.action='submit' AND e.createdAt=j.updatedAt
              AND e.actor='Agent · ' || j.provider || ' #' || j.id
          WHERE j.status='review' GROUP BY j.id HAVING count(*)=1
        ) AS matched WHERE events.id=matched.event;
      `);
    }
    this.chats = new ChatHistory(this.#db);
  }

  close() {
    this.#db.close();
  }

  #sql(sql) {
    return this.#db.prepare(sql);
  }

  // Take the writer lock before selecting a task. Concurrent workers can never
  // both observe the same available task, even across separate server processes.
  #transaction(run) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const output = run(this.#now());
      this.#db.exec('COMMIT');
      return output;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #expire(now) {
    const expired = this.#sql(
      `SELECT id,agent,project FROM tickets
      WHERE status='active' AND leaseUntil<=? AND NOT ${reserved}`,
    ).all(now);
    for (const { id, agent, project } of expired) {
      // Revoking a token cannot stop an external process writing to a checkout.
      if (this.#queue.settings(project)?.cwd) {
        this.#update(id, now, 'token=NULL, leaseUntil=NULL');
        this.#record(id, now, '系统', 'expire', `${agent} 的接单已超时，请在控制中心确认写入已停止后释放工程`);
        continue;
      }
      this.#update(id, now, "status='open', agent='', token=NULL, leaseUntil=NULL");
      this.#record(id, now, '系统', 'expire', `${agent} 的接单已超时，需求已退回队列`);
    }
  }

  #tickets(run) {
    const result = this.#transaction((now) => {
      this.#expire(now);
      // A rejected late submission must not undo an expired lease.
      this.#db.exec('SAVEPOINT request');
      try {
        return { value: run(now) };
      } catch (error) {
        if (!error.status) throw error;
        this.#db.exec('ROLLBACK TO request');
        return { error };
      }
    });
    if (result.error) throw result.error;
    return result.value;
  }

  projects() {
    return this.#sql('SELECT id,name,i.project FROM projects LEFT JOIN isolation i ON i.project=projects.id ORDER BY id')
      .all()
      .map(({ id, name, project }) => ({ id, name, ...(project ? { isolated: true } : {}) }));
  }

  // Include deleted rows so the polling version only increases, even on delete + create.
  version(project) {
    return this.#tickets(
      () =>
        this.#sql('SELECT coalesce(sum(revision),0) AS version FROM tickets WHERE project=?').get(
          this.#project(project),
        ).version,
    );
  }

  createProject(body) {
    return this.#transaction(() => this.#newProject(body?.name));
  }

  #newProject(value) {
    const name = field(value, '项目名称', 64);
    const row = this.#sql('INSERT OR IGNORE INTO projects(name) VALUES(?) RETURNING id').get(name);
    requireThat(row, '项目名称已存在', 409);
    return { id: row.id, name };
  }

  // Only the local control endpoint can supply settings or mark a setup ticket.
  // A failure at any step leaves neither a project nor a partial binding.
  setupProject({ name, settings, task, lang, engine }) {
    return this.#transaction(now => {
      const { id } = this.#newProject(name);
      if (settings) {
        const roots = this.#sql('SELECT cwd FROM dispatch_settings').all();
        requireThat(!roots.some(row => key(runtimePath(row.cwd)) === key(settings.cwd)), '该目录已经绑定到其他项目', 409);
        this.#queue.save(id, settings);
      } else if (engine) this.#queue.saveEngine(id, engine);
      let ticket = null;
      if (task) {
        ticket = this.#create({ ...task, project: id }, now).id;
        this.#sql('INSERT INTO project_setup(ticket, lang) VALUES(?,?)').run(ticket, lang);
      }
      return { id, name, cwd: settings?.cwd || '', ticket };
    });
  }

  #project(value) {
    const id = idOf(value);
    requireThat(this.#sql('SELECT 1 FROM projects WHERE id=?').get(id), '找不到项目', 404);
    return id;
  }

  image(id, { metadataOnly = false } = {}) {
    const row = this.#sql(`SELECT mime${metadataOnly ? '' : ',data'} FROM images i
      JOIN tickets t ON t.id=i.ticket WHERE i.id=? AND t.status!='deleted'`).get(idOf(id));
    requireThat(row, '找不到图片', 404);
    return metadataOnly ? { mime: row.mime } : { mime: row.mime, data: Buffer.from(row.data) };
  }

  #attach(ticket, event, images) {
    if (!images.length) return;
    const insert = this.#sql('INSERT INTO images(ticket,event,name,mime,data) VALUES(?,?,?,?,?)');
    for (const { name, mime, data } of images) insert.run(ticket, event, name, mime, data);
  }

  #record(id, now, actor, action, text = '', images = [], verification = '', job = null) {
    const event = this.#sql(
      `INSERT INTO events(ticket,actor,action,text,verification,createdAt,job)
      VALUES(?,?,?,?,?,?,?)`,
    ).run(id, actor, action, text, verification, now, job).lastInsertRowid;
    this.#attach(id, event, images);
  }

  #update(id, now, fields, ...args) {
    this.#sql(
      `UPDATE tickets SET revision=revision+1, updatedAt=?${fields ? ', ' + fields : ''}
      WHERE id=?`,
    ).run(now, ...args, id);
  }

  #detail(id) {
    const row = this.#sql(TICKET + ' AND t.id=?').get(id);
    requireThat(row, '找不到需求', 404);
    const v = this.#queue.versions.latest(id) ?? this.#queue.versions.failedBuild(id);
    const repair = this.#queue.versions.repairSource(id);
    const events = this.#sql(EVENTS).all(id).map(withImages);
    const reopen = events.findLast(e => e.action === 'reopen');
    const settings = this.#queue.settings(row.project);
    const history = settings?.isolated && this.#sql(`SELECT 1 FROM versions WHERE ticket=? AND state='merged'
      AND json_extract(data,'$.space')=? LIMIT 1`).get(row.id, this.#queue.versions.mode(row.project));
    const engine = settings?.engine ?? this.#queue.engine(row.project);
    return { ...withImages(row), engine, engineProfile: settings?.engineProfile ?? engineProfile(engine), events, ...(reopen ? { reopenImages: reopen.images } : {}),
      ...(history ? { hasHistory: true } : {}),
      ...(row.status === 'open' && this.#queue.versions.historyDraft(row.id) ? { historyDraft: true } : {}),
      ...(v || repair ? { version: { job: v?.job, state: v?.state, source: repair?.ticket, repairTicket: v?.repairTicket,
        ...(v?.state === 'merged' ? { buildPending: true } : {}),
        ...(v?.operation ? { operation: v.operation } : {}) } } : {}) };
  }

  get(id) {
    return this.#tickets(() => this.#detail(idOf(id)));
  }

  // Controller ownership is established by the linked job inside this transaction.
  // No reusable manual-claim token is written to the job or given to a model.
  control(run) {
    return this.#tickets(now => run(this.#queue, {
      now, project: id => this.#project(id),
      detail: id => this.#detail(idOf(id)),
      create: body => this.#create(body, now),
      historyNote: (id, actor, message) => {
        this.#update(id, now);
        this.#record(id, now, actor, 'comment', message);
      },
      cancelOperation: (id, actor, message) => {
        requireThat(this.#detail(id).status === 'review', '交付状态已改变', 409);
        this.#update(id, now, "status='done',result=?", message);
        this.#record(id, now, actor, 'comment', message);
      },
      noteCommit: (id, actor, commit, message) => {
        this.#update(id, now);
        this.#record(id, now, actor, 'comment', '人工提交 ' + commit + '\n' + message);
      },
      integrated: (id, actor, message) => {
        requireThat(this.#detail(id).status === 'review', '交付状态已改变', 409);
        this.#update(id, now);
        this.#record(id, now, actor, 'merge', message);
      },
      reopen: (id, actor, message) => {
        requireThat(this.#detail(id).status === 'review', '交付状态已改变', 409);
        this.#update(id, now, "status='open', agent='', result='', verification=''");
        this.#record(id, now, actor, 'reopen', message);
      },
      cancelRepair: (id, actor) => {
        requireThat(this.#detail(id).status === 'open', '请先退回合并需求', 409);
        const reason = '关联的原始交付已撤回，本轮合并需求已取消，未合入。';
        this.#update(id, now, "status='done',result=?", reason);
        this.#record(id, now, actor, 'comment', reason);
      },
      take: job => {
        const ticket = this.#detail(job.ticket);
        requireThat(ticket.status === 'open' && ticket.revision === job.revision, '排队期间需求有更新，请重新确认派发', 409);
        this.#claim(job.ticket, agent(job), now);
      },
      finish: (job, text, verification = '', images = []) => {
        const row = this.#detail(job.ticket);
        requireThat(row.status === 'active' && row.agent === agent(job), '执行者已变化，保留资源待人工检查', 409);
        const delivered = !!verification;
        this.#update(job.ticket, now, 'status=?,agent=?,leaseUntil=NULL,token=NULL,result=?,verification=?',
          delivered ? 'review' : 'open', delivered ? row.agent : '', delivered ? text : '', verification);
        this.#record(job.ticket, now, row.agent, delivered ? 'submit' : 'release', text, images, verification, delivered ? job.id : null);
      },
      renew: () => {
        this.#sql(`UPDATE tickets SET leaseUntil=?,revision=revision+1 WHERE status='active'
          AND leaseUntil<=? AND ${reserved}`).run(now + LEASE, now + LEASE / 2);
      },
    }));
  }

  list({ project, status, category, priority, agent, q } = {}) {
    return this.#tickets(() => {
      let sql = TICKET + ' AND project=?';
      const args = [this.#project(project)];
      if (status) {
        requireThat(STATUSES.includes(status), '需求状态无效');
        sql += ' AND status=?';
        args.push(status);
      }
      if (category) {
        sql += ' AND category=?';
        args.push(field(category, '分类', 32));
      }
      if (priority) {
        sql += ' AND priority=?';
        args.push(priorityOf(priority));
      }
      if (agent) {
        sql += ' AND agent=?';
        args.push(field(agent, 'Agent', 64));
      }
      if (q) {
        const query = field(q, '关键词', 200, false);
        sql += ` AND (cast(t.id AS TEXT)=? OR
          instr(lower(title||' '||description||' '||coalesce(reopenReason,'')||' '||acceptance||' '||agent||' '||creator||' '||category), lower(?)))`;
        args.push(query.replace(/^#/, ''), query);
      }
      return this.#sql(sql + ' ORDER BY priority,createdAt,id')
        .all(...args)
        .map(withImages);
    });
  }

  create(body) {
    return this.#transaction(now => this.#create(body, now));
  }

  #create(body, now) {
    const project = this.#project(body?.project);
    const creator = field(body.creator ?? '我', '发起人', 64);
    const id = this.#sql(
      `INSERT INTO tickets(project,title,description,acceptance,
      category,priority,provider,creator,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(project, ...brief(body), creator, now, now).lastInsertRowid;
    this.#attach(id, null, body.images ?? []);
    this.#record(id, now, creator, 'create');
    return this.#detail(id);
  }

  #claim(id, actor, now) {
    const token = randomBytes(24).toString('hex');
    this.#update(
      id,
      now,
      "status='active',agent=?,token=?,leaseUntil=?",
      actor,
      tokenDigest(token),
      now + LEASE,
    );
    this.#record(id, now, actor, 'claim');
    return { ...this.#detail(id), token };
  }

  claimNext(body) {
    return this.#tickets((now) => {
      const actor = field(body?.actor, '接单人', 64);
      const args = [this.#project(body.project)];
      if (this.#queue.manualConflict(args[0])) return null;
      let sql = `SELECT id FROM tickets WHERE project=? AND status='open' AND provider='' AND NOT ${reserved} AND NOT (${managed('tickets.id')})`;
      if (body.category !== undefined) {
        sql += ' AND category=?';
        args.push(field(body.category, '分类', 32));
      }
      if (body.priority !== undefined) {
        sql += ' AND priority=?';
        args.push(priorityOf(body.priority));
      }
      const next = this.#sql(sql + ' ORDER BY priority,createdAt,id LIMIT 1').get(...args);
      return next ? this.#claim(next.id, actor, now) : null;
    });
  }

  releaseExpired({ ticket, project, revision, actor }) {
    const id = idOf(ticket);
    return this.#tickets(now => {
      const row = this.#detail(id);
      requireThat(row.project === project && row.revision === revision && row.status === 'active' &&
        row.leaseUntil === null && !row.dispatchStatus, '接单状态已变化，请刷新后重试', 409);
      this.#update(id, now, "status='open',agent=''");
      this.#record(id, now, field(actor, '操作人', 64), 'release', '已确认超时的接单端停止写入');
    });
  }

  action(ticket, action, body) {
    const id = idOf(ticket);
    const actor = field(body?.actor, '操作人', 64);
    return this.#tickets((now) => {
      const row = this.#sql("SELECT * FROM tickets WHERE id=? AND status!='deleted'").get(id);
      requireThat(row, '找不到需求', 404);
      const state = (...allowed) =>
        requireThat(allowed.includes(row.status), '当前状态不允许此操作，请刷新', 409);
      if (action === 'delete') requireThat(body.revision !== undefined, '删除需求需要版本号');
      if (action === 'edit' || body.revision !== undefined) {
        requireThat(body.revision === row.revision, '需求已更新，请刷新后再操作', 409);
      }
      if (['heartbeat', 'progress', 'submit', 'release'].includes(action)) {
        state('active');
        requireThat(
          actor === row.agent &&
            typeof body.token === 'string' &&
            body.token.length === 48 &&
            tokenDigest(body.token) === row.token,
          '接单人或接单凭据不匹配',
          403,
        );
      }
      const text = field(body.text, '内容', 20000, ['progress', 'submit', 'reopen'].includes(action));
      const verification = action === 'submit' ? field(body.verification, '验证结果', 20000, false) : '';
      const images = body.images ?? [];
      if (action === 'reopen') requireThat(!this.#queue.recycling?.has(id), '正在回收工作区，请稍后重新打开', 409);
      this.#queue.versions.guard(id, action, now);
      switch (action) {
        case 'delete':
        case 'edit':
          state('open');
          requireThat(!this.#queue.has(id), '请先取消控制中心的派发', 409);
          if (action === 'delete') {
            requireThat(!this.#queue.fileWrites.has(row.project), '请等工程文件操作完成后再删除需求', 409);
            // Keep the id and linked delivery history. Old links must never name a new ticket.
            this.#update(id, now, "status='deleted'");
            this.#record(id, now, actor, 'delete');
            return { id, deleted: true };
          }
          if (body.provider === 'mcp' || (typeof body.provider === 'string' && body.provider.startsWith('mcp.'))) {
            requireThat(!this.#queue.versions.latest(id) && !this.#queue.versions.failedBuild(id) && !this.#queue.versions.repairSource(id) &&
              !this.#queue.versions.historyDraft(id),
              '该需求有关联的独立工作区，请从工程与版本处理', 409);
          }
          requireThat(body.imageTarget === undefined ||
            (body.imageTarget === 'reopen' && body.reopenReason !== undefined), '请指定本轮问题描述');
          if (body.reopenReason !== undefined) {
            const reason = field(body.reopenReason, '本轮问题描述');
            // Use the existing event, including on boards created before this field existed.
            const updated = this.#sql(`UPDATE events SET text=? WHERE id=(
              SELECT id FROM events WHERE ticket=? AND action='reopen' ORDER BY id DESC LIMIT 1
            ) RETURNING id`).get(reason, id);
            requireThat(updated, '该需求没有可修改的本轮问题描述', 409);
            if (body.imageTarget === 'reopen') this.#attach(id, updated.id, images);
          }
          this.#update(
            id,
            now,
            'title=?,description=?,acceptance=?,category=?,priority=?,provider=?',
            ...brief(body, row),
          );
          if (body.imageTarget !== 'reopen') this.#attach(id, null, images);
          break;
        case 'claim':
          state('open');
          // Explicit human takeover remains possible. External clients always
          // include their queue and the revision they inspected.
          if (body.project !== undefined) requireThat(idOf(body.project) === row.project, '需求不属于指定项目', 403);
          if (body.provider !== undefined) {
            const queue = providerId(body.provider);
            requireThat((queue === 'mcp' || queue.startsWith('mcp.')) &&
              (!row.provider || row.provider === queue), '执行平台与需求不匹配', 409);
            requireThat(body.project !== undefined && body.revision !== undefined, '请指定项目与需求版本');
          }
          requireThat(!this.#queue.has(id), '该需求已在控制中心排队', 409);
          {
            const reason = this.#queue.manualConflict(row.project);
            requireThat(!reason, reason, 409);
          }
          return this.#claim(id, actor, now);
        case 'heartbeat':
        case 'progress':
          this.#update(id, now, 'leaseUntil=?', now + LEASE);
          break;
        case 'release':
        case 'reopen':
          if (action === 'reopen') state('review', 'done');
          this.#update(
            id,
            now,
            "status='open',agent='',leaseUntil=NULL,token=NULL,result='',verification=''",
          );
          break;
        case 'submit':
          this.#update(
            id,
            now,
            "status='review',leaseUntil=NULL,token=NULL,result=?,verification=?",
            text,
            verification,
          );
          break;
        case 'accept':
          state('review');
          this.#update(id, now, "status='done'");
          this.#queue.accepted(row, now);
          break;
        case 'comment':
          requireThat(text || images.length, '请填写评论或附加图片');
          this.#update(id, now);
          break;
        default:
          requireThat(false, '未知操作');
      }
      if (action !== 'heartbeat') {
        this.#record(id, now, actor, action, text, action === 'edit' ? [] : images, verification);
      }
      return this.#detail(id);
    });
  }
}
