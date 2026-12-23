import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { maxImages } from '../src/images.mjs';
import { taskPrompt } from '../public/prompt.js';
import { scopes, readOnly, isolatedUE } from './resources.mjs';
import { ensure } from './queue.mjs';
import { needsEditor } from './engines.mjs';

const guide = fileURLToPath(new URL('../QuestBoardForAgent.md', import.meta.url));
const ueClient = fileURLToPath(new URL('../scripts/ue-client.py', import.meta.url));
const noArgs = { type: 'object', properties: {}, additionalProperties: false };

// Tools close over the assigned job. The model cannot select a project, ticket,
// arbitrary file or URL. A new set of callbacks is bound for each live turn.
export function brief(store, job, supplement, log, access = {}, activeTurn = () => true) {
  const name = store.projects().find(p => p.id === job.project).name;
  const ticket = store.get(job.ticket);
  const category = ticket.category;
  const prompt = taskPrompt({
    project: job.project, name, category, ticket: job.ticket, guide, port: access.port, standards: job.standards,
    rework: !!job.resumeFrom && !job.session,
    ...(ticket.kind === 'setup' ? { setup: ticket, lang: ticket.lang, automatic: true,
      cwd: access.workspace?.path || job.cwd } : {}),
  });
  let fetched = false;

  function current() {
    return store.control((q, tx) => {
      const active = q.job(job.id);
      ensure(active.status === 'running' && active.phase === job.phase && active.ticket === job.ticket,
        '此轮执行已结束');
      return tx.detail(job.ticket);
    });
  }
  const tools = [
    {
      name: 'questboard_guide', description: '读取本机 QuestBoardForAgent.md 工作手册。',
      inputSchema: noArgs,
      async call() {
        current();
        const text = await readFile(guide, 'utf8');
        log('已读取 QuestBoardForAgent.md');
        return { text };
      },
    },
    {
      name: 'questboard_read', description: '读取本轮已接单的需求、验收标准、授权、附件索引及历史。before 为更早动态的游标。',
      inputSchema: { ...noArgs, properties: { before: { type: 'integer', minimum: 1 } } },
      async call({ before } = {}) {
        ensure(before === undefined || (Number.isSafeInteger(before) && before > 0), '动态游标无效', 400);
        const t = current();
        const history = t.events.filter(e => (!before || e.id < before) &&
          (e.text || e.verification || e.images.length));
        const events = history.slice(-8);
        // Historical paths in a resumed thread can point at a removed checkout.
        // Provide the saved delivery snapshot without exposing any session IDs
        // or expanding access outside this round's workspace.
        const handoff = !before && t.hasHistory && job.isolated && store.control(q => {
          const old = q.db.prepare(`SELECT job FROM versions WHERE ticket=? AND state='merged'
            AND json_extract(data,'$.space')=? ORDER BY job DESC LIMIT 1`).get(t.id, q.versions.mode(job.project));
          const v = old && q.versions.get(old.job);
          if (!v?.retiredAt || v.cwd !== job.cwd) return;
          const files = v.plan?.delta ?? v.files ?? [];
          return { job: v.job, merged: v.merged, undoneBy: v.undoneBy, summary: v.summary,
            verified: v.evidence?.note?.slice(0, 1200), files: files.slice(0, 64), total: files.length,
            note: '旧工作区已回收，请使用本轮 grant.workspace.path，核对最新主线和撤销记录。' };
        });
        const payload = {
          project: { id: t.project, name, engine: job.engine, engineProfile: job.engineProfile },
          ticket: t.id, revision: t.revision,
          title: t.title, category, description: t.description, reopenReason: t.reopenReason ?? undefined,
          acceptance: t.acceptance,
          images: t.images, reopenImages: t.reopenImages, events,
          ...(handoff ? { handoff } : {}),
          before: history.length > events.length ? events[0].id : null,
          grant: { dynamic: job.dynamic, phase: job.phase, readOnly: readOnly(job), maxReviewImages: maxImages,
            paths: job.paths, exclusive: job.exclusive, ue: job.ue, editor: job.ue, ...access,
            ...(access.mcpPort && { uePython: ueClient }) },
          supplement: supplement || undefined,
        };
        log(`已读取需求 #${t.id} · 版本 ${t.revision} · ${t.imageCount} 张图片`);
        if (!before) fetched = true;
        return { text: JSON.stringify(payload) };
      },
    },
    {
      name: 'questboard_image', description: '按附件 ID 查看当前需求或其历史中的一张图片。',
      inputSchema: { ...noArgs, properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'] },
      async call({ id }) {
        const t = current();
        const belongs = list => list.some(image => image.id === id);
        ensure(belongs(t.images) || t.events.some(e => belongs(e.images)), '该附件不属于当前需求', 403);
        const { data } = store.image(id);
        const preview = await sharp(data).autoOrient().resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 92 }).toBuffer();
        log(`已读取需求 #${t.id} 的图片 #${id}`);
        return { text: `图片 #${id}`, image: 'data:image/webp;base64,' + preview.toString('base64') };
      },
    },
  ];
  // A provider may bind the tool list only once, on the read-only first turn.
  // Recheck the live phase and port on every call, including after a resume.
  if (isolatedUE(job) && !job.legacyBuild) tools.push({
    name: 'questboard_build_slot',
    description: '编译前 acquire，收到 acquired:true 后才能编译。忙时稍后重试。等编译子进程退出后 release。',
    inputSchema: { ...noArgs, properties: { action: { type: 'string', enum: ['acquire', 'release'] } }, required: ['action'] },
    async call({ action } = {}) {
      ensure(activeTurn() && fetched && access.mcpPort && !readOnly(job), '本轮没有 UE 编译授权');
      const acquired = store.control(q => q.buildSlot(job, action));
      return { text: JSON.stringify({ acquired }) };
    },
  });
  const sources = access.workspace?.repair?.sources;
  if (sources?.length) tools.push({
    name: 'questboard_source',
    description: '按 grant.workspace.repair.sources 中的 ticket 读取关联提交当时的完整需求和交付说明。',
    inputSchema: { ...noArgs, required: ['ticket'], properties: { ticket: { type: 'integer', minimum: 1 } } },
    async call({ ticket } = {}) {
      current();
      const ref = sources.find(s => s.ticket === ticket);
      ensure(ref, '该需求不属于本次合并', 403);
      const row = store.control(q => q.versions.get(ref.job));
      ensure(row?.project === job.project && row.ticket === ref.ticket &&
        (row.tip === ref.commit || row.merged === ref.commit), '关联提交与记录不符', 409);
      log('已读取合并来源 #' + ticket + ' · ' + ref.commit);
      return { text: JSON.stringify({ ticket, commit: ref.commit, tip: row.tip, files: row.files,
        delivery: row.source ?? row.summary, evidence: row.evidence }) };
    },
  });
  return { prompt, tools, fetched: () => fetched };
}

export function parseAnswer(answer) {
  let result;
  try { result = JSON.parse(answer.trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, '')); }
  catch { return null; }
  if (result?.status === 'resources') return result;
  if (!['review', 'blocked'].includes(result?.status)) return null;
  const fields = [result.result, result.verification];
  if (!fields.every(v => typeof v === 'string' && v.trim() && v.length <= 20000 && !v.includes('\0'))) return null;
  return result;
}

export function validateRequest(job, data) {
  ensure(job.dynamic && job.phase < 12, '自动切换资源次数已达上限，请人工检查', 400);
  const { exclusive, reason, editor = data.ue } = data;
  ensure(typeof exclusive === 'boolean' && typeof editor === 'boolean' &&
    (data.ue === undefined || data.ue === editor) && typeof reason === 'string'
    && reason.trim() && reason.length <= 500 && !reason.includes('\0'), '申请资源的格式不正确', 400);
  const paths = scopes(job.cwd, data.paths);
  if (job.isolated) ensure(!paths.some(path => /(^|\/)\.(git|agents|codex)(\/|$)/i.test(path)),
    '不能申请版本管理与运行元数据', 400);
  const ue = editor || needsEditor(paths, job.engineProfile);
  ensure(!exclusive || !paths.length, '独占工程时不能同时指定局部写入范围', 400);
  ensure(job.exclusive !== exclusive || job.ue !== ue || paths.length !== job.paths.length ||
    paths.some(p => !job.paths.includes(p)), '重复请求相同资源，已停止自动执行', 400);
  return { paths, exclusive, ue, reason: reason.trim() };
}
