import test from 'node:test';
import assert from 'node:assert/strict';
import { render } from './view.mjs';

test('renders an isolated snapshot, preserving event order and millisecond timestamps', () => {
  const time = new Date(2026, 11, 13, 15, 4, 7, 31).valueOf();
  const html = render({
    provider: 'Mock Agent', startedAt: time, peak: 3, editorPeak: 1,
    tasks: [
      { id: 1, title: '场景', status: 'done', events: [
        { kind: 'message', text: '第一条\n第二行', time: time + 5 },
        { kind: 'result', text: '最终回填', time }
      ] },
      { id: 2, title: '动作', status: 'running', events: [] },
      { id: 3, title: '交互', status: 'failed', events: [] }
    ],
    checks: [
      { label: '并发', status: 'pass', note: '三项任务' },
      { label: '回填', status: 'fail', note: '部分失败' },
      { label: '接管', status: 'unknown' }
    ]
  });
  assert.match(html, /隔离验证.*未启动真实 UE/s);
  assert.match(html, /2026-12-13 15:04:07/);
  assert.match(html, /任务并发峰值<b>3.*模拟编辑器并发峰值<b>1/s);
  assert.match(html, /已完成任务<b>1 <small>\/ 3.*检查通过<b>1 <small>\/ 3/s);
  assert.equal(html.match(/<details\b/g).length, 3);
  assert.equal(html.match(/<details open>/g).length, 1);
  assert.match(html, /15:04:07\.036.*Agent 消息.*第一条\n第二行.*15:04:07\.031.*结果.*最终回填/s);
  assert.match(html, /已完成.*执行中.*失败.*通过.*未通过.*未验证/s);
});

test('escapes provider data and public events as inert text, excluding unrequested fields', () => {
  const unsafe = `<script>"&'</script>`;
  const long = 'A'.repeat(8192);
  const html = render({
    provider: unsafe, private: 'hidden-value',
    tasks: [{ id: 1, title: unsafe, status: 'running',
      events: [{ kind: unsafe, text: unsafe + long, private: 'hidden-value' }] }],
    checks: [{ label: unsafe, note: unsafe, status: 'unknown' }]
  });
  assert.equal(html.match(/&lt;script&gt;&quot;&amp;&#39;&lt;\/script&gt;/g).length, 6);
  assert.ok(html.includes(long));
  assert.doesNotMatch(html, /hidden-value|<script|<link|<iframe|\bsrc=/i);
  assert.match(html, /default-src 'none'/);
});

test('missing values remain distinct from measured zeroes', () => {
  assert.match(render(), /任务并发峰值<b>—.*暂无任务.*暂无验证结果/s);
  const html = render({ peak: 0, editorPeak: 0, tasks: [{ id: 1, title: '空', status: 'running' }] });
  assert.match(html, /任务并发峰值<b>0.*模拟编辑器并发峰值<b>0.*暂无执行记录/s);
  assert.doesNotMatch(html, /undefined|NaN|Invalid Date/);
});
