<div align="center">

<img src="public/mark.svg" width="64" height="64" alt="">

# QuestBoard

**你和编程 Agent 共用的本地游戏开发看板。**

**简体中文** · [English](README.en.md)

[![Download](https://img.shields.io/github/v/release/YzQND/QuestBoard?label=%E4%B8%8B%E8%BD%BD&color=6355e9&style=flat-square)](https://github.com/YzQND/QuestBoard/releases/latest)
[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-398459?style=flat-square)](https://nodejs.org/en/download)
[![MIT](https://img.shields.io/badge/License-MIT-53637d?style=flat-square)](LICENSE)

[快速开始](#快速开始)　·　[使用手册](docs/guide.md)　·　[配置 Agent](docs/RUNNERS.md#中文)　·　[反馈问题](https://github.com/YzQND/QuestBoard/issues)

</div>

![QuestBoard 示例项目的需求卡片与开发进度](docs/board.png)

## 快速开始

1. 安装 [Node.js 24 或更高版本](https://nodejs.org/en/download)，保留 npm 和 PATH 选项。
2. [下载最新发布版](https://github.com/YzQND/QuestBoard/releases/latest)，解压附件中的 `QuestBoard-*.zip` 到可写目录。
3. Windows 双击 **`Start-QuestBoard.cmd`**。首次启动会联网安装依赖，随后浏览器打开[本机看板](http://127.0.0.1:4317/)。

先在示例项目中试用。基础看板无需 Git、游戏引擎或 Agent。保持启动窗口运行，按 `Ctrl+C` 停止服务。

<details>
<summary>从源码启动</summary>

在项目根目录运行以下命令。下次启动只需 `npm start`。

```sh
npm ci --omit=dev
npm start
```

</details>

## 从一张需求到验收

> **调整悬崖边的跟随镜头**<br>
> 角色靠近悬崖时拉远镜头，让玩家看到下一个落点。离开边缘后恢复原距离。交付两张同一位置的前后对比图。

| 步骤 | 在看板里做什么 |
| --- | --- |
| **接入工程** | 点左上角项目名 → 新建项目。选择已有目录，或填写名称、引擎和游戏类型生成初始化需求。 |
| **分派需求** | 添加参考图和验收条件。自己接单，或选择 Codex、Claude Code、Google Antigravity 等平台，确认权限并开启调度。 |
| **验收成果** | 对照截图检查落点和镜头距离。需要调整时直接在原卡片上退回，保留每轮反馈。 |

引擎按项目设置，Agent 按需求选择。数据保存在本机。仅绑定可信工程，真实分派可能修改文件并消耗账户额度。

## 进一步了解

- [接入 Unreal Engine、Unity 或 Godot](docs/guide.md#开发引擎与-agent-平台) · [新建项目](docs/guide.md#新建或接入项目)
- [配置 Agent 和 ACP](docs/RUNNERS.md#中文) · [外部 MCP 接入](docs/MCP.md#中文) · [工作 Agent 手册](QuestBoardForAgent.md)
- [用离线演示体验 Git 并行开发](docs/PARALLEL.md#先在离线环境体验) · [数据存储与预览模式](docs/guide.md#数据与配置)
- [开发与测试](docs/guide.md#开发与测试) · [编写第三方适配器](docs/ADAPTERS.md#中文) · [MIT 许可证](LICENSE)
