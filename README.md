![QuestBoard](docs/questboard.svg)

<div align="center">

**游戏开发的本地需求看板。给每张卡片选一个 Agent，用实际交付验收。**

**[下载最新版](https://github.com/YzQND/QuestBoard/releases/latest)**　 ·　 [快速开始](#快速开始)　 ·　 [使用手册](docs/guide.md)　 ·　 [English](README.en.md)

</div>

在同一款游戏里，你可以把角色移动交给 Codex，让 Claude Code 调整镜头，自己验收关卡。每条需求都保留参考图、执行记录、交付截图和历次反馈。

[![浮岛纪行示例看板，展示待接单、进行中、待验收和已完成的需求](docs/board.png)](docs/board.png)

## 快速开始

**Windows**　安装 [Node.js 24+](https://nodejs.org/en/download)（含 npm），从 [Releases](https://github.com/YzQND/QuestBoard/releases/latest) 下载 `QuestBoard-*.zip`，解压后双击 **`Start-QuestBoard.cmd`**。首次启动会联网安装依赖，并打开[本机看板](http://127.0.0.1:4317/)。

<details>
<summary>从源码运行</summary>

```sh
git clone https://github.com/YzQND/QuestBoard.git
cd QuestBoard
npm ci --omit=dev
npm start
```

再次启动只需在项目目录运行 `npm start`。按 `Ctrl+C` 停止服务。

</details>

> [!TIP]
> 先打开示例项目「浮岛纪行」，按 <kbd>/</kbd> 搜索「二段跳」。看看一条“手感不对”的反馈如何变成可验证的条件，包括下一帧起跳、离地宽限 100 毫秒、不能无限连跳。试用看板无需安装引擎、Git 或 Agent。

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
> 想先看两个 Agent 改到同一行代码会怎样？安装 Git 和项目依赖后，在根目录运行 `npm run demo`。[离线演示](docs/PARALLEL.md#先在离线环境体验)使用临时仓库和模拟 Agent，不消耗模型额度。

---

**使用**　[配置 Agent](docs/RUNNERS.md#中文) · [并行开发](docs/PARALLEL.md) · [数据与配置](docs/guide.md#数据与配置) · [反馈问题](https://github.com/YzQND/QuestBoard/issues)<br>
**开发**　[测试与打包](docs/guide.md#开发与测试) · [MCP](docs/MCP.md#中文) · [适配器开发](docs/ADAPTERS.md#中文) · [Agent 手册](QuestBoardForAgent.md) · [MIT](LICENSE)
