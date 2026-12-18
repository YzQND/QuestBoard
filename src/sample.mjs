import { readFileSync } from 'node:fs';

// Use the same queue and actions as a real project. No sample workers are started.
export function seed(store) {
  const { id: project } = store.createProject({ name: '浮岛纪行（示例）' });
  const creator = '制作人';
  function ticket(priority, category, title, description, acceptance, cover) {
    const images = cover
      ? [
          {
            name: cover + '.webp',
            mime: 'image/webp',
            data: readFileSync(new URL('../sample/' + cover + '.webp', import.meta.url)),
          },
        ]
      : [];
    return store.create({ project, creator, priority, category, title, description, acceptance, images }).id;
  }
  const note = (id, actor, text) => store.action(id, 'comment', { actor, text });
  function work(id, actor, progress, result, verification, done) {
    const { token } = store.action(id, 'claim', { actor });
    if (progress) store.action(id, 'progress', { actor, token, text: progress });
    if (result) store.action(id, 'submit', { actor, token, text: result, verification });
    if (done) store.action(id, 'accept', { actor: creator });
  }

  const save = ticket(
    'P0',
    '程序',
    '修复跨岛传送后存档丢失',
    '传送到新岛屿后立即退出游戏，再次读档时会回到上一个岛屿。',
    '跨岛后立即退出并重进，角色与背包状态均正确。',
  );
  work(
    save,
    'Core-01',
    '',
    '将落点确认和背包快照放入同一次存档。',
    '三个岛屿各往返 5 次，重进后位置与背包物品均一致。',
    true,
  );
  note(save, creator, '也验证过旧存档，可以正常载入。');
  const gate = ticket(
    'P1',
    '特效',
    '森林传送门开启特效',
    '符文依次点亮，中心能量漩涡从微光过渡到稳定状态。',
    '开启时长 1.2 秒，连续触发没有残留粒子。',
    'gate',
  );
  work(
    gate,
    'VFX-03',
    '',
    '完成符文点亮、漩涡扩散与常驻三段效果。',
    '在森林入口连续开启 20 次，关闭后粒子数归零。',
    true,
  );
  ticket(
    'P2',
    '音频',
    '补充不同地表的脚步声',
    '为泥土、木板和浅水区域分别匹配行走和奔跑音效。',
    '场景切换时音效跟随当前地表。',
  );
  const inventory = ticket(
    'P2',
    'UI',
    '手柄背包导航适配',
    '支持用方向键切换物品，返回背包时保留高亮位置。',
    '仅使用手柄可完成选择、使用和丢弃。',
  );
  work(
    inventory,
    'UI-02',
    '',
    '增加方向键焦点移动和返回时的格子定位。',
    '已在满背包与空背包中检查焦点切换。',
    true,
  );

  const ship = ticket(
    'P1',
    '场景美术',
    '云海飞艇外观设计',
    '调整飞艇轮廓和帆布配色，在晚霞中保持清晰的辨识度。',
    '远景能看清吊舱、气囊和尾翼，提供黄昏场景预览。',
    'airship',
  );
  work(
    ship,
    'Art-02',
    '',
    '采用象牙白与珊瑚红相间的气囊，强化吊舱的暗部轮廓。',
    '已在黄昏和正午光照下查看远景，待确认轮廓。',
  );
  note(ship, 'Art-02', '保留了尾翼的小旗帜，便于观察风向。');
  const ui = ticket(
    'P2',
    'UI',
    '优化任务追踪 HUD 布局',
    '缩短目标提示的占用宽度，避免长文本遮挡角色和路标。',
    '16:9 与 21:9 下长标题均不溢出。',
  );
  work(
    ui,
    'UI-02',
    '',
    '限制提示宽度，长标题最多显示两行。',
    '在 1920×1080 和 3440×1440 下检查过中文长标题。',
  );
  note(ui, creator, '手柄模式下也请保留按键提示。');
  note(ui, 'UI-02', '已在最后一行保留按键图标。');

  const jump = ticket(
    'P0',
    '程序',
    '优化角色二段跳手感',
    '调整起跳加速度与空中转向，解决连续跳跃时的输入延迟。',
    '按键后下一帧触发，离地宽限 100 毫秒，不可无限连跳。',
  );
  work(jump, 'Core-01', '已完成输入缓存，正在对比不同帧率下的转向响应。');
  note(jump, creator, '优先保证落地后立即起跳的响应。');
  const cave = ticket(
    'P1',
    '地编',
    '水晶洞窟光照与动线调整',
    '通过主水晶和发光蘑菇引导玩家前往洞窟深处。',
    '关闭导航提示后仍能辨认主路，暗部有足够层次。',
    'cavern',
  );
  work(cave, 'Level-04', '已标出入口至主水晶的三个引导点。');
  const anim = ticket(
    'P2',
    '动画',
    '补充待机时的披风摆动',
    '让披风随风向轻微飘动，并在起跑时自然衔接。',
    '无明显穿插和循环跳帧。',
  );
  work(anim, 'Anim-01', '正在检查强风下的边缘穿插。');

  const island = ticket(
    'P1',
    '场景美术',
    '风车浮岛场景细化',
    '丰富风车周围的植被层次，突出岛屿边缘的瀑布和云海。',
    '从起始平台能清晰读出风车和落脚点，提交远近景对比图。',
    'island',
  );
  note(island, 'Level-04', '请保留通往风车的石板小路。');
  note(island, creator, '同意，近景可以增加向日葵。');
  const boss = ticket(
    'P1',
    '关卡策划',
    '设计守卫者 Boss 二阶段机制',
    '加入阶段转换和范围预警，让玩家有机会观察并做出反应。',
    '给出触发条件、预警时间与应对方式。',
  );
  note(boss, creator, '二阶段希望多用浮岛之间的高低差。');
  ticket(
    'P3',
    'UI',
    '地图标记增加分类筛选',
    '允许独立显示收集物、任务目标和传送点。',
    '切换地图后保留筛选状态。',
  );
}
