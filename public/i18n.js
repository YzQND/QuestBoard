import { centerMessages, formatCenterMessage } from './center-messages.js';
import { sampleMessages } from './sample-messages.js';

// Only interface text and the bundled sample are localized. API identifiers,
// stored ticket data, author names and project paths remain unchanged.
export const en = localStorage.getItem('qbLanguage') === 'en';
document.documentElement.lang = en ? 'en' : 'zh-CN';
export const tr = (chinese, english) => en ? english ?? chinese : chinese;
export function setLanguage() {
  localStorage.setItem('qbLanguage', en ? 'zh' : 'en');
  location.reload();
}
const categories = {
  程序: 'Programming', 文案策划: 'Narrative Design', 关卡策划: 'Level Design',
  动画: 'Animation', 场景美术: 'Environment Art', 技术美术: 'Technical Art', UI: 'UI',
  地编: 'World Building', 特效: 'VFX', 音频: 'Audio', 测试: 'QA', 其他: 'Other',
  策划: 'Game Design', 美术: 'Art', 关卡: 'Level Design', 界面: 'UI',
};
export const englishCategory = value => Object.hasOwn(categories, value) ? categories[value] : value;
export const categoryLabel = value => en ? englishCategory(value) : value;
export function sampleText(text) {
  if (!en || !text) return text;
  if (Object.hasOwn(sampleMessages, text)) return sampleMessages[text];
  const repair = /^合并协调 · (#\d+) 与 (#\d+|主线) · (.+)$/.exec(text);
  if (repair) return 'Merge ' + repair[1] + ' with ' + (repair[2] === '主线' ? 'main' : repair[2]) + ' · ' + (sampleMessages[repair[3]] ?? repair[3]);
  return text;
}

export const ueChannel = settings => !settings?.engineProfile || ['auto', 'unreal'].includes(settings.engineProfile);
export const channelLabel = settings => ueChannel(settings) ? tr('UE 通道', 'UE slot') : tr('编辑器通道', 'editor slot');

const fields = {
  标题: 'Title', 需求描述: 'Description', 验收标准: 'Acceptance criteria', 分类: 'Category',
  项目名称: 'Project name', 操作人: 'Display name', 本轮问题描述: 'Revision notes', 验证结果: 'Test results',
  内容: 'Message', 发起人: 'Author', 接单人: 'Assignee', 关键词: 'Search term',
};
const messages = {
  '编号无效': 'Invalid ID.',
  '项目名称已存在': 'That project name is taken. Choose another name.',
  '找不到项目': 'Project not found.',
  '找不到需求': 'Ticket not found.',
  '找不到图片': 'Image not found.',
  '交付状态已改变': 'The delivery status has changed.',
  '需求状态无效': 'Invalid ticket status.',
  '当前状态不允许此操作，请刷新': 'This action is unavailable. Refresh to see the latest status.',
  '需求已更新，请刷新后再操作': 'The ticket has changed. Refresh and try again.',
  '接单人或接单凭据不匹配': 'This assignee or claim token does not match.',
  '请先取消控制中心的派发': 'Cancel the dispatch in Agent Center first.',
  '请等工程文件操作完成后再删除需求': 'Wait for file operations to finish before deleting this ticket.',
  '该需求没有可修改的本轮问题描述': 'There are no revision notes to edit.',
  '该需求已在控制中心排队': 'This ticket is already queued in Agent Center.',
  '请填写评论或附加图片': 'Write a comment or attach an image.',
  '无法连接服务，请检查 QuestBoard 是否已启动': 'Cannot connect. Make sure QuestBoard is running.',
  '服务异常，请查看本机服务日志': 'Server error. Check the local server log.',
  '服务正在停止': 'The server is shutting down.',
  '优先级应为 P0 到 P3': 'Priority must be between P0 and P3.',
  '单次最多上传 6 张图片': 'Attach up to six images at a time.',
  '每张图片不能超过 8 MiB': 'Each image must be 8 MiB or smaller.',
  '图片的 Base64 编码无效': 'Invalid image encoding.',
  '请求过大': 'The request is too large.',
  '请填写本机工程目录的绝对路径': 'Enter an absolute path to a local project folder.',
  '工程目录不存在或无法访问': 'The project folder does not exist or cannot be accessed.',
  '请选择本机工程文件夹，不能使用磁盘根目录': 'Choose a project folder, not a drive root.',
  '工程目录不能与 QuestBoard 目录重叠': 'Keep the game project and QuestBoard in separate folders.',
  '找不到 Codex，请安装官方客户端或配置 QUESTBOARD_CODEX_BIN 指向 CLI 可执行文件': 'Codex was not found. Install the official client or set QUESTBOARD_CODEX_BIN to the CLI executable.',
  ...centerMessages,
};
export function message(text) {
  if (!en || typeof text !== 'string') return text;
  if (Object.hasOwn(messages, text)) return messages[text];
  const match = /^(?:请填写)?(.+?)(格式无效|不能超过 (\d+) 个字符)?$/.exec(text);
  if (match && Object.hasOwn(fields, match[1])) {
    const label = fields[match[1]];
    if (match[3]) return label + ' must be at most ' + match[3] + ' characters.';
    if (match[2]) return label + ' is invalid.';
    if (text.startsWith('请填写')) return label + ' is required.';
  }
  const missing = '尚未创建制作标准目录 ';
  if (text.startsWith(missing)) return 'Standards folder not created yet: ' + text.slice(missing.length);
  return formatCenterMessage(text);
}
