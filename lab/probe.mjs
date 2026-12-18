import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { Pool } from './pool.mjs';

const titles = ['验证运行中追加指令与跨进程恢复', '验证中断后继续执行', '验证独立会话与结果回填'];
const marker = () => 'QB-' + randomBytes(4).toString('hex');

function verifyReply(result, code) {
  if (result.status !== 'completed' || result.answer.trim() !== code) {
    throw new Error('最终回复未通过校验');
  }
}

// Optional controls are discovered from the supplied sessions. Missing controls
// must never look like successful tests or prevent a basic round trip.
export async function probe(factory, { onSaved, onEvent, keep = false, waitMs = 1000 } = {}) {
  const db = new Store(':memory:');
  const pool = new Pool({ limit: 3, capacity: { editor: 1 } });
  const report = { startedAt: Date.now(), tasks: [], checks: [], peak: 0 };
  const check = (label, ok, note) => report.checks.push({
    label, status: ok == null ? 'unknown' : ok ? 'pass' : 'fail', note
  });
  const root = mkdtempSync(join(tmpdir(), 'questboard-lab-'));
  const ids = new Set();
  const saved = marker();
  const dirs = [];
  let active = 0, provider, savedId, steering, interruption, resuming;

  async function run(session, task, text, intervene) {
    let started = false;
    let control;
    let timer;
    try {
      const result = await session.run(text, (kind, value) => {
        task.log(kind, value);
        if (kind === 'start' && !started) {
          started = true;
          report.peak = Math.max(report.peak, ++active);
          if (intervene) {
            timer = setTimeout(() => {
              control = intervene();
              control.catch(() => {}); // Awaited below even if the turn finishes later.
            }, waitMs);
          }
        }
      });
      if (intervene && !control) throw new Error('会话在介入前结束');
      return result;
    } finally {
      clearTimeout(timer);
      if (started) active--;
      await control;
    }
  }

  async function submit(job, code, withResource) {
    const { task, actor, token } = job;
    await withResource('editor', async () => {
      task.log('resource', '占用模拟编辑器通道');
      await delay(35);
      task.log('resource', '释放模拟编辑器通道');
    });
    db.action(task.id, 'submit', { actor, token, text: code, verification: '已核对唯一校验码' });
    if (db.get(task.id).status !== 'review') throw new Error('提交后未进入待验收');
    task.log('result', '校验通过，隔离工单已提交至待验收');
    task.status = 'done';
  }

  function failed(task, error) {
    task.status = 'failed';
    task.log('error', error.message);
  }

  try {
    const project = db.createProject({ name: 'QuestBoard Lab' }).id;
    for (const title of titles) db.create({ project, title, description: '隔离验证，无工程内容' });
    provider = await factory({ cwd: root });
    report.provider = provider.name;
    check('执行环境', true, provider.info);
    const jobs = titles.map((_, index) => {
      const actor = 'worker-' + (index + 1);
      const { id, title, token } = db.claimNext({ project, actor });
      const cwd = join(root, actor);
      dirs.push(cwd);
      mkdirSync(cwd);
      const task = {
        id, title, status: 'running', events: [],
        log(kind, text) {
          const event = { time: Date.now(), kind, text };
          task.events.push(event);
          onEvent?.(id, event);
        },
      };
      report.tasks.push(task);
      return { actor, token, cwd, task };
    });

    await Promise.all(jobs.map((job, index) => pool.run(async ({ withResource }) => {
      const { task, cwd } = job;
      try {
        const session = await provider.open({ cwd, save: index === 0 && !!provider.resume });
        if (!session.id) throw new Error('适配器未提供会话标识');
        ids.add(session.id);
        const code = index === 0 && !session.steer ? saved : marker();
        if (index === 0 && provider.resume) {
          savedId = session.id;
          onSaved?.(savedId);
        }
        if (index === 0 && session.steer) {
          steering = false;
          const response = await run(session, task,
            'QuestBoard isolated check. Remember ' + saved + '. First say READY as a progress update, then use one shell command to sleep 12 seconds. After waiting reply only ORIGINAL unless redirected.',
            async () => {
              await session.steer('Change the final response. Reply only ' + code);
              task.log('steer', '运行中已追加新校验码');
            });
          verifyReply(response, code);
          steering = true;
          task.log('status', '已确认追加指令改变了最终回复');
        } else {
          if (index === 1 && session.interrupt) {
            interruption = false;
            const response = await run(session, task,
              'QuestBoard isolated check. Use one shell command to sleep 8 seconds then reply only WAITED.',
              async () => {
                await session.interrupt();
                task.log('interrupt', '已请求中断当前轮次');
              });
            if (response.status !== 'interrupted') throw new Error('未收到中断事件');
            task.log('resume', '已确认中断，在同一会话发起下一轮');
          }
          const prompt = index === 0 ? 'Remember ' + saved + '. ' : '';
          verifyReply(await run(session, task, prompt + 'No tools. Reply only ' + code), code);
          if (index === 1 && session.interrupt) interruption = true;
        }
        if (index !== 0 || !savedId) await submit(job, code, withResource);
      } catch (error) { failed(task, error); }
    })));

    const first = jobs[0];
    if (savedId && first.task.status === 'running') {
      resuming = false;
      try {
        await provider.close();
        provider = await factory({ cwd: root });
        const session = await provider.resume({ id: savedId, cwd: first.cwd });
        if (session.id !== savedId) throw new Error('恢复后的会话标识发生变化');
        first.task.log('resume', '重新连接，在原会话中查询首轮记忆码');
        verifyReply(await run(session, first.task, 'No tools. Reply only with the code I asked you to remember in the first message, not the redirected reply.'), saved);
        resuming = true;
        await pool.run(({ withResource }) => submit(first, saved, withResource));
      } catch (error) { failed(first.task, error); }
    }
    if (savedId && !keep && provider.archive) {
      try { await provider.archive(savedId); }
      catch { check('测试会话归档', false, '自动归档未完成，测试会话可能仍可见'); }
    }
    report.editorPeak = pool.peakFor('editor');
    check('会话并发', ids.size === 3 && report.peak === 3,
      `${ids.size} 个独立会话，执行轮次重叠峰值 ${report.peak}`);
    check('运行中追加', steering, steering == null ? '未执行追加测试' : '检查最终回复是否采用追加指令中的校验码');
    check('中断与继续', interruption, interruption == null ? '未执行中断测试' : '确认中断事件后，在原会话再次请求并核对回复');
    check('跨进程恢复', resuming, resuming == null ? '未执行恢复测试' : '关闭原连接，重新连接后核对首轮记忆码');
    const done = jobs.filter(j => db.get(j.task.id).status === 'review').length;
    check('模拟编辑器与回填', report.editorPeak === 1 && done === jobs.length,
      `${done} 张隔离工单进入待验收。使用单进程互斥队列`);
    return report;
  } finally {
    await provider?.close();
    db.close();
    for (const dir of [...dirs, root]) {
      if (keep && savedId && (dir === dirs[0] || dir === root)) continue;
      try { rmdirSync(dir); }
      catch { /* Never recursively remove files created by other processes. */ }
    }
  }
}
