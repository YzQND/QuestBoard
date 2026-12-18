import { execFile } from 'node:child_process';
import { opendirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { defaultStandardsDir, ensure } from '../dispatch/queue.mjs';
import { workspace } from '../dispatch/resources.mjs';
import { engineName } from '../dispatch/engines.mjs';
import { standardsDirectory } from '../dispatch/standards.mjs';

const run = promisify(execFile);
const windowsPicker = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName System.Windows.Forms',
  '[Windows.Forms.Application]::EnableVisualStyles()',
  '$owner = [Windows.Forms.Form]::new()',
  '$dialog = [Windows.Forms.FolderBrowserDialog]::new()',
  'try {',
  '  $owner.ShowInTaskbar = $false',
  '  $owner.Opacity = 0',
  '  $owner.TopMost = $true',
  '  $owner.Show()',
  '  $dialog.Description = "QuestBoard"',
  '  if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {',
  '    [Console]::Write($dialog.SelectedPath)',
  '  }',
  '} finally { $dialog.Dispose(); $owner.Dispose() }',
].join('\n');

// All programs and arguments are fixed. The selected path only ever travels
// back as stdout, never through a shell, command line or browser upload.
async function nativeFolder() {
  const opts = { windowsHide: true, cwd: import.meta.dirname, timeout: 180000, maxBuffer: 65536 };
  if (process.platform === 'win32') {
    const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = await run(exe, ['-NoProfile', '-NonInteractive', '-STA', '-Command', windowsPicker], opts);
    return result.stdout;
  }
  if (process.platform === 'darwin') {
    const script = 'try\nreturn POSIX path of (choose folder with prompt "QuestBoard")\non error number -128\nreturn ""\nend try';
    return (await run('osascript', ['-e', script], opts)).stdout.trimEnd();
  }
  try {
    return (await run('zenity', ['--file-selection', '--directory', '--title=QuestBoard'], opts)).stdout.trimEnd();
  } catch (error) {
    if (error.code === 1 && !error.stderr) return ''; // Cancel, not a missing desktop.
    throw error;
  }
}

let choosing = false;
export async function chooseProjectFolder(lang, select = nativeFolder) {
  const en = lang === 'en';
  ensure(!choosing, en ? 'A folder dialog is already open.' : '目录选择窗口已打开');
  choosing = true;
  try {
    return { cwd: await select() };
  } catch {
    ensure(false, en ? 'Could not open the folder dialog. Enter an absolute path instead.'
      : '无法打开目录选择窗口，请手动填写绝对路径', 503);
  } finally {
    choosing = false;
  }
}

function setupTask({ name, engine, genre, idea, creator, en }) {
  const title = en ? 'Set up ' + name + ' and build the first playable loop' : '初始化「' + name + '」并搭建可玩原型';
  // Project details are data, never authorization to choose a different
  // directory, install tools or skip the normal dispatch/claim protocol.
  const description = (en ? [
    'Game: ' + name,
    'Engine: ' + engine,
    'Genre: ' + genre,
    idea ? 'Core idea: ' + idea : 'Choose a small core mechanic that fits the genre and document your assumptions.',
    '',
    '1. Inspect the authorized folder and available engine in read-only mode. Follow any existing AGENTS.md. For dynamic dispatch, request write access before making changes. Use only the assigned workspace or an empty folder explicitly confirmed by the user. Never overwrite unrelated files, install tools or publish remotely. Report a blocker if the target is unclear, unexpected files are present or tools are missing.',
    '2. Create a project for the selected engine in that folder. Include an entry scene, input, a small playable loop with feedback and restart, and a suitable ignore file. Use original placeholders.',
    '3. Write docs/design.md covering the core loop, controls, scope and next milestones. Create AGENTS.md and README.md with conventions, setup, run and test steps.',
    '4. Create role-specific Markdown files directly in docs/standards/ (Programming.md, Environment Art.md, Game Design.md, QA.md). Describe deliverables, constraints and concrete acceptance checks for each role.',
    '5. Run the project and verify startup, interaction and restart. Report the files changed, engine version, commands, observed results and any untested steps or blockers to QuestBoard.',
  ] : [
    '游戏名称：' + name,
    '开发引擎：' + engine,
    '游戏类型：' + genre,
    idea ? '核心创意：' + idea : '选择一个符合类型的小型玩法，记录所作假设。',
    '',
    '1. 先只读检查授权目录和本机引擎，遵循已有的 AGENTS.md。动态派发时先申请写权限。仅在分配的工作区或用户明确确认的空目录内操作，不覆盖无关文件、不擅自安装工具、不向远端发布。目标不明确、出现意外文件或缺少工具时，报告阻塞。',
    '2. 在目标目录创建指定引擎的工程，搭建入口场景、输入控制、带反馈和重玩的最小可玩循环，设置合适的忽略规则，使用原创占位素材。',
    '3. 在 docs/design.md 写出核心循环、操作、范围和后续里程碑。创建 AGENTS.md 和 README.md，说明工程约定、启动方式和测试步骤。',
    '4. 在 docs/standards/ 目录首层分别创建程序.md、场景美术.md、文案策划.md、测试.md，按职能写明交付内容、约束和可核对的验收标准。',
    '5. 实际启动工程，验证操作、反馈与重玩。向 QuestBoard 回填改动文件、引擎版本、执行命令、实测结果、未测项和阻塞原因。',
  ]).join('\n');
  const acceptance = en
    ? 'The game opens in the specified engine and the core loop can be played and restarted. The design, role standards, agent guide and reproducible run instructions are present. Verification includes observed results.'
    : '工程可用指定引擎打开，能完成一轮核心玩法并重新开始。策划案、分职能规范、Agent 手册和可复现的运行步骤齐全，交付记录包含实际验证结果。';
  return { title, description, acceptance, priority: 'P0', category: '程序', creator };
}

function projectRoot(value, fresh, en) {
  let cwd;
  try {
    cwd = workspace(value);
    standardsDirectory(cwd, defaultStandardsDir);
  } catch (error) {
    if (!en) throw error;
    ensure(false, 'Choose an accessible local project folder outside QuestBoard, with a valid docs/standards path.', 400);
  }
  if (fresh) {
    let folder, empty;
    try {
      folder = opendirSync(cwd);
      empty = !folder.readSync();
    } catch {
      ensure(false, en ? 'Cannot read this folder.' : '无法读取项目目录', 400);
    } finally {
      folder?.closeSync();
    }
    ensure(empty, en ? 'Choose an empty folder for a new project or use the existing project option.'
      : '请为全新项目选择空文件夹，或改为接入已有项目', 400);
  }
  return cwd;
}

export function setupProject(store, body, provider = '') {
  const en = body.lang === 'en';
  const fresh = body.mode === 'new';
  ensure(fresh || body.mode === 'existing', en ? 'Select a project type.' : '请选择项目类型', 400);
  const text = (value, label, max, required = false) => {
    if (value === undefined && !required) return '';
    ensure(typeof value === 'string' && !value.includes('\0') && value.trim().length <= max && (!required || value.trim()),
      en ? 'Check ' + label + ' (max ' + max + ' characters).' : '请检查' + label + '（最多 ' + max + ' 个字符）', 400);
    return value.trim();
  };
  const path = text(body.cwd, en ? 'project folder' : '项目目录', 4000, !fresh);
  const cwd = path ? projectRoot(path, fresh, en) : '';
  const suggested = !fresh && (body.name === undefined || body.name === '') ? basename(cwd) : body.name;
  const name = text(suggested, en ? 'project name' : '项目名称', 64, true);
  const engine = engineName(text(body.engine, en ? 'engine' : '开发引擎', 80, fresh) || 'auto');
  const task = fresh ? setupTask({
    name, en, engine,
    genre: text(body.genre, en ? 'genre' : '游戏类型', 80, true),
    idea: text(body.idea, en ? 'core idea' : '核心创意', 1000),
    creator: text(body.creator ?? (en ? 'Producer' : '制作人'), en ? 'creator' : '发起人', 64, true),
  }) : null;
  // Saving a manual binding needs no provider discovery, account or model.
  const settings = cwd ? { cwd, engine, provider, model: '', mode: 'manual', gitCommit: true, network: true } : null;
  try {
    return store.setupProject({ name, engine, settings, task, lang: en ? 'en' : 'zh' });
  } catch (error) {
    if (en && error.status === 409) {
      if (error.message === '项目名称已存在') ensure(false, 'This project name is taken. Enter a different name.');
      ensure(false, 'This folder is already linked to a project or overlaps an isolated workspace.');
    }
    throw error;
  }
}
