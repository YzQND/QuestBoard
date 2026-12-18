# QuestBoard 托管适配器 · Managed adapters

[中文](#中文) · [English](#english) · [examples/adapter.mjs](../examples/adapter.mjs) · [runners/example.test.mjs](../runners/example.test.mjs)

## 中文

托管适配器让用户在单条需求上选平台，由调度中心启动 Agent 并记录交付。若平台可直接接入现有驱动，参见 [RUNNERS.md](RUNNERS.md)。需要用户自行启动客户端、管理权限时，使用 [MCP 外部接单](MCP.md#中文)。

### 离线运行示例

在仓库根目录用 Node.js 24+ 运行第一条命令即可。第二条还需要安装仓库依赖。

```sh
node examples/adapter.mjs
node --test runners/example.test.mjs
```

示例只统计标题为 `Count description lines` 的需求描述中的非空行，独立运行会得到 `Non-empty lines: 2`。其他标题返回 `blocked`。示例不启动模型、不联网、不写文件。测试在内存数据库、临时空目录和独立注册表中通过真实调度中心验证按需求路由与待验收事件。两者均不会把示例添加到正在使用的看板。

### 接入自己的平台

1. 将示例复制到受信任且 Agent 无权改写的位置，去掉末尾的独立演示，替换 `create`。使用平台原生工具时，导出 `export default [{ id, name, tools: true, nativeTools: true, create }]`。一个模块可导出多个适配器。
2. `id` 必须唯一且稳定，匹配 `^[a-z][a-z0-9_-]{0,31}$`，避开 `mcp` 和已注册平台。公开显示名 `name` 长度为 1–64，不能全为空白或含控制字符。
3. 在单独的测试安装中，将环境变量 `QUESTBOARD_ADAPTERS` 指向已审查的本机 `.mjs` 绝对路径，再启动看板。下例假设模块位于安装目录的上一级。只在该进程的启动环境中配置，勿把路径或凭据提交到仓库。

```powershell
$env:QUESTBOARD_ADAPTERS = (Resolve-Path -LiteralPath '../my-adapter.mjs').Path
npm start
```

在测试需求的**分派**窗口选择该平台，明确资源范围后启动调度。移除启动环境变量并重启即可卸载。模块以服务进程的权限执行，依赖包也要审查。HTTP 请求只能选择已注册的标识，禁止用需求内容、引擎名或模型名决定可执行文件、模块路径或凭据。

### 每轮调用约定

1. `create({ cwd, model, effort, tools, fetched })` 创建独立驱动，返回 `{ open, close }`。每轮重新绑定工具和权限。驱动负责平台认证、用量检查和协议转换。
2. `open({ cwd, save, title, readOnly, permissions })` 返回 `{ id, run }`。会话 `id` 是不含凭据的非空字符串。使用传入的 `cwd`，它可能是独立工作区。将 `readOnly`、`permissions.network` 和 `permissions.writableRoots` 对应到本轮平台授权。标题仅供显示。
3. 在 `run(prompt, emit)` 中把提示词和本轮工具交给 Agent。通过 `emit('start', text)` 报告开始，还可发送 `status`、`tool`、`message`、`error`。事件和驱动的 `info` 会展示给用户，勿记录密钥、原始协议或私有会话内容。
4. 从列表按名称取工具，核对会话、轮次和 `inputSchema` 后调用 `await tool.call(args)`，返回 `{ text, image? }`。每轮先用 `questboard_read({})` 读取当前工单和 `grant`。`fetched()` 表示本轮是否已读取工单，用它检查原生工具的授权请求，还要核对请求所属会话和操作范围。工单已由调度中心领取，不要重复接单。
5. 完成时返回 `{ status: 'completed', answer: JSON.stringify(payload) }`。中断时返回 `{ status: 'interrupted' }`。以下各行是独立的 `payload` 示例，`result` 和 `verification` 均须如实填写。只有动态分派才能在停止当前阶段写入后请求下一阶段资源。

```jsonl
{"status":"review","result":"统计到两行","verification":"去掉空白行后重新计数","files":[]}
{"status":"blocked","result":"缺少源文件","verification":"已核对授权范围，无法进行构建"}
{"status":"resources","paths":["Source/Camera"],"exclusive":false,"editor":false,"reason":"修改镜头组件"}
```

启用 Git 代提交时，`files` 列出本轮所有改动文件的相对路径，包含新增和删除。交付截图用 `images` 列出工作区内相对路径。详见[交付协议](../QuestBoardForAgent.md)。

`close()` 必须等待子进程、工具和后台写入停止，并能处理启动失败与中断。无法确认停止时抛错。创建驱动前失败要自行清理。只有可公开的错误才能标记 `error.safe = true`，必要时用 `error.pause = true` 暂停该平台。

### 能力声明

所有托管适配器都要声明 `tools: true`，为每轮绑定独立的工单工具，再选择下面一种执行方式。注册表检查声明，实际权限由适配器及运行环境落实。其他布尔能力默认关闭。

| 声明 | 实现要求 |
| --- | --- |
| `nativeTools: true` | 由受信平台用原生工具读写文件、运行命令和验证。将 `grant` 中的路径、联网和编辑器授权传递给 Agent。所需系统隔离由平台和运行者配置。 |
| `sandbox: true` | 适配器能强制执行当前授权，无法落实时停止。离线示例只使用内存数据。 |
| `resume` | 提供 `driver.resume({ id, cwd, readOnly, permissions })`，重新绑定本轮权限与工具，返回相同会话 ID。 |
| `phases` | 需要 `resume`。支持只读分析、申请资源和授权变更后的继续执行。 |
| `steer`、`interrupt` | 分别实现 `session.steer(text)` 和 `session.interrupt()`，收到平台确认后再返回。 |
| `images`、`extraRoots` | 分别支持附件图像数据 URI、明确授权的额外写入目录。 |
| `limit` | 该平台并发上限，正整数。 |
| `catalog({ cwd })`、`link(id)` | 可选函数。前者返回如 `{ models: [{ id: 'small' }], defaultModel: 'small' }` 的公开选项，后者只返回经过校验、可公开的会话链接。 |

若平台接受 stdio MCP，可复用 [toolBridge](../runners/bridge.mjs)。每轮调用 `await toolBridge(tools, isTurnActive)`，将返回的 `command`、`args`、`env` 仅交给本轮受信任的客户端，结束时 `await bridge.close()`。桥接密钥不可记录或复用。桥接仅传递工单业务信息，不转发文件或终端操作。

## English

Managed adapters let users pick a provider on each ticket. Agent Center starts the agent and records its delivery. Check [RUNNERS.md](RUNNERS.md) for existing drivers. Use [external MCP claims](MCP.md#english) when users need to launch the client and control its permissions themselves.

### Run the example offline

Run the first command from the repository root with Node.js 24+. The second also requires the repository dependencies.

```sh
node examples/adapter.mjs
node --test runners/example.test.mjs
```

The demo counts non-empty description lines for tickets titled `Count description lines`. Expect `Non-empty lines: 2` when running it directly. Other titles return `blocked`. The adapter runs without a model, network access or file writes. The test exercises real per-ticket routing and a review submission through Agent Center with an in-memory database, an empty temporary directory and a private registry. Neither command installs the example on your board.

### Add a provider

1. Copy the example to a trusted location outside the agent’s write access. Remove the standalone demo and replace `create`. For a provider using its native tools, use `export default [{ id, name, tools: true, nativeTools: true, create }]`. A module can export several adapters.
2. Pick a unique, stable `id` matching `^[a-z][a-z0-9_-]{0,31}$`. Avoid `mcp` and registered IDs. Use a nonblank public `name` of 1–64 characters without control characters.
3. On a separate test installation, set `QUESTBOARD_ADAPTERS` to the absolute path of a reviewed local `.mjs` module before startup. This PowerShell example places the module one level above the installation. Keep paths and credentials out of version control.

```powershell
$env:QUESTBOARD_ADAPTERS = (Resolve-Path -LiteralPath '../my-adapter.mjs').Path
npm start
```

Select the provider in **Dispatch** on a test ticket, specify its resource scope and start the scheduler. Unset the variable and restart to unload it. The module and its dependencies run with the server's permissions. Review both. HTTP requests may only select registered IDs. Never derive commands, module paths or credentials from tickets, engine labels or model names.

### Turn lifecycle

1. `create({ cwd, model, effort, tools, fetched })` returns an independent driver with `{ open, close }`. Rebind tools and grants on every turn. Handle authentication, usage checks and protocol translation inside the adapter.
2. `open({ cwd, save, title, readOnly, permissions })` returns `{ id, run }`. Use a non-empty string session ID free of credentials. Use the supplied `cwd`, which may be an isolated workspace. Map `readOnly`, `permissions.network` and `permissions.writableRoots` to the provider’s permissions for this turn. Treat the title as display data.
3. In `run(prompt, emit)`, pass the prompt and current tools to the agent. Call `emit('start', text)` on start. Other events are `status`, `tool`, `message` and `error`. Users can see events and driver `info`. Keep secrets, raw protocol data and private conversations out of them.
4. Resolve tools by name from the supplied list. Check the active session, turn and `inputSchema`, then call `await tool.call(args)` to get `{ text, image? }`. Start each turn with `questboard_read({})` for the current ticket and `grant`. `fetched()` tells you whether that read occurred this turn. Check it along with the session and operation scope before approving native tool requests. Agent Center handles claims and submissions.
5. Return `{ status: 'completed', answer: JSON.stringify(payload) }` or `{ status: 'interrupted' }`. Each line below is one possible `payload`. Give accurate, non-empty results and verification. Only dynamic jobs may request resources, after all writes for the current phase have stopped.

```jsonl
{"status":"review","result":"Counted two lines","verification":"Recounted after trimming blank lines","files":[]}
{"status":"blocked","result":"Missing source file","verification":"Checked granted paths. Could not build."}
{"status":"resources","paths":["Source/Camera"],"exclusive":false,"editor":false,"reason":"Edit camera component"}
```

With managed Git commits, list all changed files, including additions and deletions, as relative paths in `files`. Optional `images` hold workspace-relative screenshot paths. See the [delivery protocol](../QuestBoardForAgent.md) in Chinese.

`close()` must wait for subprocesses, tools and background writes to stop, including on failed startup or cancellation. Throw if shutdown cannot be confirmed. Clean up any resources allocated before `create` fails. Set `error.safe = true` only on public messages. Use `error.pause = true` to pause that provider when necessary.

### Capabilities

Declare `tools: true`, bind fresh ticket tools each turn and choose one execution mode below. The registry checks the declaration. The adapter and its environment implement the permissions. Other boolean capabilities default to false.

| Declaration | Implementation |
| --- | --- |
| `nativeTools: true` | Let a trusted platform handle files, commands and verification. Pass paths, network permission and editor access from `grant` to the agent. The operator and platform provide any required system isolation. |
| `sandbox: true` | Enforce the current grant and stop if enforcement is unavailable. The offline example works entirely in memory. |
| `resume` | Implement `driver.resume({ id, cwd, readOnly, permissions })`. Rebind the new tools and grant, then return the same session ID. |
| `phases` | Requires `resume`. Support read-only analysis, resource requests and continuation under changed grants. |
| `steer`, `interrupt` | Implement `session.steer(text)` and `session.interrupt()` respectively. Wait for provider acknowledgement. |
| `images`, `extraRoots` | Handle attachment image data URIs and explicitly granted additional write roots, respectively. |
| `limit` | Positive integer limiting concurrent jobs on this provider. |
| `catalog({ cwd })`, `link(id)` | Optional functions returning public choices such as `{ models: [{ id: 'small' }], defaultModel: 'small' }` and a validated public session link, respectively. |

For platforms that accept stdio MCP, reuse [toolBridge](../runners/bridge.mjs). Call `await toolBridge(tools, isTurnActive)` for each turn. Supply the resulting `command`, `args` and `env` only to the current trusted client and finish with `await bridge.close()`. Never log or reuse the bridge key. The bridge carries ticket information only. It does not forward filesystem or terminal operations.
