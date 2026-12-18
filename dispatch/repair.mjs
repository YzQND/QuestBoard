// Keep both source deliveries immutable. A repair is a real, unassigned ticket,
// not permission to start another paid session or change the main branch.
function describe(t) {
  return [
    '#' + t.id + ' ' + t.title,
    t.description && '需求　' + t.description.slice(0, 1800),
    t.reopenReason && '返工　' + t.reopenReason.slice(0, 800),
    t.comments?.length && '最新补充　' + t.comments.at(-1).text.slice(0, 600),
    t.acceptance && '验收　' + t.acceptance.slice(0, 1200),
    t.result && '交付　' + t.result.slice(0, 1100),
    t.verification && '验证　' + t.verification.slice(0, 900),
  ].filter(Boolean).join('\n');
}

export function requestRepair(q, tx, version, plan, failure) {
  const { versions } = q;
  if (version.repair) {
    return versions.edit(version, 'blocked', { reason: '合并需求再次失败，请制作人核对后退回修改。' + failure, plan }, tx.now);
  }
  const input = tx.detail(version.ticket);
  const candidates = plan.history.split('\n').map(line => line.split(' ')[0]);
  const peers = [];
  for (const commit of candidates) {
    const rows = q.db.prepare(`SELECT job,ticket,data FROM versions WHERE project=? AND state='merged'
      AND json_extract(data,'$.merged')=?`).all(version.project, commit);
    for (const row of rows) {
      const prior = JSON.parse(row.data);
      if (!prior.repair && row.ticket !== version.ticket) {
        const related = prior.files?.some(file => version.files.includes(file));
        peers.push({ job: row.job, ticket: row.ticket, related, commit,
          summary: prior.summary || describe(tx.detail(row.ticket)) });
      }
    }
  }
  peers.sort((a, b) => Number(b.related) - Number(a.related));
  const conflict = plan.conflicts.length > 0;
  const description = [
    conflict ? '合并时出现冲突。工作区从带冲突内容的候选版本开始，请对照两个提交解决。'
      : '各自交付后，组合验证发现不兼容。请先复现，再协调改动。',
    '共同基准　' + plan.base, '主线版本　' + plan.target, '任务提交　' + plan.tip,
    '本次起点　' + plan.candidate,
    conflict ? '冲突文件\n' + plan.conflicts.join('\n').slice(0, 1800) : '失败证据\n' + failure.slice(0, 2000),
    '新交付\n' + describe(input),
    '主线侧\n' + (peers.slice(0, 2).map(p => p.summary).join('\n\n').slice(0, 5800) ||
      '含人工或外部提交。按上面的实际版本核对主线差异。'),
    '主线提交\n' + (plan.history || '无新增提交').slice(0, 2000),
    '用 questboard_source 按编号读取两侧原始交付，用 git diff 比较基准与两侧提交。只在本需求的工作区修改。目标冲突或无法确认时报告阻塞，交由制作人决定。',
  ].join('\n\n');
  const repair = tx.create({
    project: version.project, creator: 'QuestBoard', category: '程序', priority: input.priority,
    title: ('合并协调 · #' + version.ticket + (peers.length ? ' 与 #' + peers[0].ticket : ' 与主线') + ' · ' + input.title).slice(0, 160),
    description: description.slice(0, 20000),
    acceptance: '保留双方验收目标和人工修改，解释冲突的解决方式，分别验证双方功能并验证组合结果。不能删除测试、跳过失败项或覆盖二进制资产。',
  });
  q.db.prepare('INSERT INTO repairs VALUES(?,?)').run(repair.id, version.job);
  return versions.edit(version, 'fixing', { plan, repairTicket: repair.id, reason: '等待合并需求 #' + repair.id,
    sources: [{ job: version.job, ticket: version.ticket, commit: version.tip },
      ...peers.map(({ job, ticket, commit }) => ({ job, ticket, commit }))],
    related: peers.map(p => p.ticket), evidence: null, failure }, tx.now);
}

export function snapshotDelivery(ticket, result) {
  const { title, id, description, reopenReason, acceptance, events } = ticket;
  const comments = events.filter(e => e.action === 'comment' && e.text).slice(-3)
    .map(({ actor, text }) => ({ actor, text: text.slice(0, 2000) }));
  const source = { id, title, description, reopenReason, acceptance, comments,
    result: result.result, verification: result.verification };
  return { source, summary: describe(source) };
}
