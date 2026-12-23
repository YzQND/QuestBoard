![QuestBoard](docs/questboard.svg)

<div align="center">

**QuestBoard 是一个面向独立游戏制作人的 AI 游戏开发管理平台。**

**[快速开始](#快速开始)**　 ·　 [下载最新版](https://github.com/YzQND/QuestBoard/releases/latest)　 ·　 [使用手册](docs/guide.md)　 ·　 [Agent 手册](#agent-手册)　 ·　 [English](README.en.md)

</div>

随着 AI Agent 能力的提升，越来越多的 Agent 平台开始支持多智能体协作（Swarm）。我们已经可以通过一句话描述游戏创意，让 Agent 自主拆解任务、组织协作并完成开发。

然而，游戏开发是一个需要持续决策、反复打磨的过程。当所有开发任务都由 Agent 自主编排时，制作人往往难以掌握具体的开发进度、干预执行过程，也难以追溯每一次设计调整和开发决策。

**QuestBoard 希望让游戏制作人在享受 AI 并行开发效率的同时，始终掌握游戏开发的主导权。**

QuestBoard 借鉴传统游戏项目管理模式，建立以需求为核心的 AI 协作开发流程。制作人和 Agent 均可发布需求，多个 Agent 可以实时接取需求、并行开发并提交成果，由制作人随时介入、调整方向和验收交付。

围绕这一工作模式，QuestBoard 提供了以下核心功能：

- **需求看板** — 统一管理需求、优先级、参考素材和验收标准，完整记录从需求提出到最终验收的全过程。
- **[聊聊需求](docs/guide.md#聊聊需求)** — 与 Codex、Claude Code 或 Antigravity 在项目内讨论设计，引用工程文件和已有需求，把方案整理成可编辑的草稿，发布后手动分派。
- **动态调度** — 根据需求优先级、资源占用和任务依赖协调多个 Agent 并行工作，支持人工分派与自动调度。
- **多 Agent 平台协作** — 支持 Codex、Claude Code、Google Antigravity 及其他 ACP 兼容平台，在同一项目中为不同需求选择合适的 Agent。
- **版本管理** — 基于 Git 独立工作区隔离并行开发任务，支持自动合入、冲突协调、版本验证与成果追溯。
- **多引擎支持** — 支持 Unreal Engine、Unity、Godot 及自定义开发环境，既可以从零创建游戏，也可以接入已有工程。

> **以需求为单位进行项目管理，让平台轻量化，让开发敏捷化**

[![浮岛纪行示例看板，展示待接单、进行中、待验收和已完成的需求](docs/board.png)](docs/board.png)

## 快速开始

先安装 [Git](https://git-scm.com/downloads) 和 [Node.js 24 或更高版本](https://nodejs.org/en/download)（含 npm），然后在终端运行以下命令。

```sh
git clone https://github.com/YzQND/QuestBoard.git
cd QuestBoard
npm ci --omit=dev
npm start
```

首次安装依赖需要联网。启动后访问[本机看板](http://127.0.0.1:4317/)。以后在项目目录运行 `npm start` 即可，Windows 用户也可以双击 `Start-QuestBoard.cmd`。按 `Ctrl+C` 停止服务。

旧版用户请先按[升级指南](docs/guide.md#升级-questboard)备份数据并手动升级一次，之后 Windows 解压版可点击右上角版本号更新。

> [!TIP]
> 用 `git clone` 下载项目后，可以直接让具备本地文件和终端操作权限的 Agent 阅读[项目文档](docs/guide.md)，完成基础配置、启动 QuestBoard 并确认看板可以正常访问。
>
> QuestBoard 内置了示例项目「浮岛纪行」，用于展示完整的需求管理流程。制作人创建需求，明确开发目标、优先级和验收标准，Agent 接取需求后自动/手动开展开发工作，实时更新执行进度并提交交付成果（在 **Agent 控制中心** 可手动管理需求分配、浏览 Agent 工作记录）。制作人根据验收标准进行审核，确认完成或退回修改。

## 用在自己的游戏里

### 1. 选择工程

点击左上角项目名 → **新建项目**。已有工程直接选文件夹。新游戏只需填写名称、引擎和类型，看板会生成一条初始化需求，交给 Agent 搭建首个可玩场景。

<details>
<summary>查看新建项目表单</summary>

![项目名称、引擎、类型和可选的玩法描述](docs/project.png)

</details>

### 2. 按需求选择 Agent

先在本机安装并登录要用的 CLI，再重启看板。在 **Agent 控制中心 → 执行设置** 绑定可信工程，按 <kbd>N</kbd> 新建需求，写下验收标准并粘贴参考图。

- **引擎跟随项目**　支持 Unreal Engine、Unity、Godot 和自定义引擎。编译、运行编辑器和实机验证由接单 Agent 完成。
- **平台跟随需求**　点击 **分派任务**，选择 Codex、Claude Code 或 Google Antigravity（ACP）。核对权限和所有项目的队列，再点 **开启调度**。

### 3. 对照交付验收

在原卡片查看截图和验证记录。需要返工时点 **退回修改**，附上本轮反馈。多人并行开发时，可以用 Git 独立工作区隔离改动，合入后再验收游戏效果。

> [!NOTE]
> QuestBoard 目前以 **Codex 和 Unreal Engine（UE）** 作为首选开发与实践环境，针对实际游戏开发场景进行了较为深入的适配与验证。
>
> 在持续的项目实践中，已验证多 Agent 并行开发、独立 Git 工作区、UE 二进制资产访问协调、自动版本合入、冲突处理及交付验收等核心功能。其他 Agent 平台和游戏引擎的适配与实践验证仍在持续完善。

## Agent 手册

**[制作人 Agent 手册](QuestBoardForProducer.md)** — 与 Agent 敲定方案后，让它将确认的需求发布到指定项目。

**[工作 Agent 手册](QuestBoardForAgent.md)** — 供接单的 Agent 查阅，涵盖需求领取、资源申请、进度更新和成果交付。

---

**使用**　[配置 Agent](docs/RUNNERS.md#中文) · [并行开发](docs/PARALLEL.md) · [数据与配置](docs/guide.md#数据与配置) · [反馈问题](https://github.com/YzQND/QuestBoard/issues)<br>
**开发**　[测试与打包](docs/guide.md#开发与测试) · [MCP](docs/MCP.md#中文) · [适配器开发](docs/ADAPTERS.md#中文) · [MIT](LICENSE)
