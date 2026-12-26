# 直接分派给 Agent · Managed dispatch

[中文](#中文) · [English](#english) · [第三方适配器 / Adapter guide](ADAPTERS.md)

## 中文

### 在看板里使用 Claude Code

1. 用运行看板的账户安装并登录[官方 Claude Code](https://code.claude.com/docs/en/setup)。看板会自动查找 CLI。找不到时将 `QUESTBOARD_CLAUDE_BIN` 设为可信程序的绝对路径，Windows 下使用 `claude.exe`。更改启动环境后重启这份看板。
2. 在「Agent 控制中心 → 执行设置」绑定可信工程。新建或编辑待接单需求，选择「Agent 平台 → Claude Code」，也可以直接在「分派任务」里选。项目的模型偏好不会为其他需求指定平台。
3. 第一次建议选「平台默认」，用一张小需求试跑，例如“创建 `docs/controls.md`，列出当前项目的移动和暂停操作，读回并核对说明”。确认本次授权，点「开启调度」。无需复制提示词、配置外部 MCP 或另外打开会话。
4. 在执行记录查看进度、停止原因和待验收结果。返工时可继续同一平台的可用会话或新建会话。换平台时会重新读取需求和历史。Claude Code 的会话由本机 CLI 管理，清理记录可能影响继续执行。

看板直接调用用户安装的[官方 CLI](https://code.claude.com/docs/en/cli-reference)，使用 CLI 可用的认证与计费方式。**真实分派可能消耗订阅额度或产生 API 费用**。看板不会在读取模型菜单时调用模型，也无法预先确认账户额度或每种模型是否可用。需要仅用订阅时，请检查启动环境中的 API 凭据及 CLI 认证。可选别名为 `sonnet`、`opus`、`haiku`，可用性由账户决定。若启动失败，请检查 CLI 版本、登录、额度和策略，处理后重新开启调度并核对原任务。不会自动切到其他平台。

### 平台能力

| 功能 | Codex | Claude Code | 通用 ACP |
| --- | --- | --- | --- |
| 按需求分派、停止、附件工具、提交验收 | 支持 | 支持 | 支持，图片识别取决于客户端 |
| 资源分配 | 按阶段或整单 | 按阶段或整单 | 整单 |
| 会话恢复 | 支持 | 支持 | 显式开启并通过握手后支持 |
| 运行中追加指令 | 支持 | 不支持 | 不支持 |
| 编辑器通道附加可写目录 | 支持 | 支持 | 授权随工单传递，原生挂载取决于代理 |

### 原生工具与授权

Codex、Claude Code 和 ACP 代理使用各自的原生工具读写文件、运行命令、编译和验证游戏。Claude Code 和 ACP 无需安装 Codex CLI。看板负责调度、记录交付、Git 代提交和项目验证。接单时，看板通过专用工具提供工单、附件、规则和授权。

每轮先读取工单。`grant` 包含联网许可、路径范围和编辑器通道授权。Codex 和 Claude Code 可先只读分析，再申请写入范围和编辑器通道。持有写入和通道授权时，可使用已配置的额外目录。ACP 在分派时一次指定整单范围。支持[附加工作区](https://agentclientprotocol.com/protocol/v1/session-setup#additional-workspace-roots)的代理在创建或恢复会话时会收到本次授权的目录列表。

平台管理原生工具、子 Agent 和扩展。子 Agent 与主 Agent 共用本轮工单的授权。聊需求时的写入规则见[聊聊需求](guide.md#聊聊需求)。

**只向可信代理分派可信工程。** 原生 Shell 和插件的实际访问能力取决于平台配置和系统账户。路径锁与编辑器通道用于协调任务，无法逐个拦截原生工具操作。需要强制隔离时，请在原生平台和操作系统中限制文件、命令和网络访问。模型服务可能收到工单、附件、代码和工具输出。要自行启动客户端，参见[外部 MCP 接单](MCP.md#中文)。

### ACP 连接错误与自动重试

启动阶段遇到明确的临时网络错误时，QuestBoard 最多重试两次，分别等待 2 秒和 5 秒。发出任务后，仅在平台支持恢复原会话、明确返回失败且尚未读取需求或开始执行时重试。等待期间可停止已启动的任务。登录失败、限流、额度不足、无法确认执行状态或已有工具活动时不会自动重发任务。

看板只显示归类后的错误。Antigravity 若返回空结果，看板会尝试读取本次进程默认日志的末尾，判断是否在获取模型配置时断网。自定义日志位置或日志格式变化可能使这项诊断不可用。

### 添加 ACP 代理

选择支持 [Agent Client Protocol v1](https://agentclientprotocol.com/protocol/v1/initialization) 和会话级 MCP 的可信本机 stdio 代理，先在代理中完成登录并检查其原生工具权限。看板不转发 `fs/*` 或 `terminal/*`，因此代理需自带工程操作能力。

在当前实例的数据目录创建 `runners.json`。常规安装默认使用 `data/`，预览版使用 `data-preview/`。下方 `command` 是占位符，请换成实际可执行文件的绝对路径。`args` 按代理文档填写启动 ACP 的参数，每个参数为一个独立字符串。如果代理默认使用 ACP，可留空数组。

```json
{
  "acp": {
    "studio": {
      "name": "Studio ACP",
      "command": "<absolute-path-to-trusted-acp-executable>",
      "args": [],
      "resume": false,
      "limit": 1
    }
  }
}
```

重启当前实例，在需求中选择 **Studio ACP**，指定整单资源范围并分派。请先确认代理可以自主执行任务。

ACP 代理请求审批时，看板只对当前会话、当前轮次内符合授权的请求选择单次允许（`allow_once`）。看板不会授予永久权限。代理自行执行的原生工具仍沿用平台权限。

模型沿用代理默认值。可用不同 ID 添加多个代理，`limit` 限制单个平台的并发数。仅当代理支持 [session/load](https://agentclientprotocol.com/protocol/v1/session-setup) 并能在恢复时重新绑定本轮工具，才设置 `resume: true`。恢复会话时仍按整单分配资源。配置无效或重名会阻止启动。不要在参数中写令牌或提交本机配置。`agents.json` 仅用于外部 MCP 人工接单。

#### 接入 Google Antigravity

用运行看板的账户安装并登录 [Google Antigravity 官方 CLI](https://antigravity.google/docs/cli/acp/)，用 [`agy login --status`](https://antigravity.google/docs/cli/reference/) 检查登录状态。看板会复用该登录并启动 [`agy acp --disable-telemetry`](https://antigravity.google/docs/ide/extensions/acp/)，无需手动启动 ACP。

重启看板后，若在 PATH、Windows 的 `%LOCALAPPDATA%\agy\bin` 或 `~/.local/bin` 找到 CLI，会自动注册，无需创建配置。自动注册时沿用看板的并发设置。下方手动配置中的 `"limit": 1` 会将该平台限制为一次执行一单，删除该字段即可沿用看板的并发设置。

**可选手动覆盖**　在数据目录的 `runners.json` 的 `acp` 下添加 `antigravity`，保留已有条目。将 `command` 替换为 `agy` 可执行文件的绝对路径。重启这份看板，在需求中选择 **Google Antigravity** 并分派。

```json
{
  "acp": {
    "antigravity": {
      "name": "Google Antigravity",
      "command": "<absolute-path-to-agy>",
      "args": ["acp", "--disable-telemetry"],
      "resume": true,
      "limit": 1
    }
  }
}
```

## English

### Dispatch to Claude Code

1. Install the [official Claude Code CLI](https://code.claude.com/docs/en/setup) and sign in as the user running the board. If discovery fails, set `QUESTBOARD_CLAUDE_BIN` to the absolute path of the trusted executable (`claude.exe` on Windows). Restart this board after changing its environment.
2. Link a trusted project under **Agent Center → Settings**. Choose **Agent provider → Claude Code** on a new or open ticket, or select it directly in **Dispatch**. Project model preferences do not assign other tickets.
3. Start with **Provider default** and a small task such as “Create `docs/controls.md`, document movement and pause controls, and verify the saved text.” Confirm the grant and **Start scheduler**. No prompt copying, external MCP configuration or separate chat is needed.
4. Review progress, interruptions and submissions in the timeline. For revisions, resume an available session with the same provider or start a new one. Changing providers starts fresh with the latest ticket and history. Clearing local CLI history may prevent resumption.

QuestBoard runs your installed [CLI](https://code.claude.com/docs/en/cli-reference) with its available authentication and billing method. **Real jobs may consume subscription usage or incur API charges.** Check the launch environment for API credentials if you intend to use a subscription only. The menu does not call a model or verify quota. Access to the optional `sonnet`, `opus` and `haiku` aliases depends on your account. If a job fails, check CLI compatibility, sign-in, usage and policies before restarting scheduling and reviewing the job. There is no automatic provider switch.

### Provider capabilities

| Feature | Codex | Claude Code | Generic ACP |
| --- | --- | --- | --- |
| Ticket dispatch, stop, attachment tools, submission | Yes | Yes | Yes, image interpretation depends on the client |
| Resource grants | Phased or whole job | Phased or whole job | Whole job |
| Resume | Yes | Yes | Opt-in after negotiation |
| Live instructions | Yes | No | No |
| Extra writable folders with an editor slot | Yes | Yes | Included in the grant, native support varies |

### Native tools and permissions

Codex, Claude Code and ACP agents use their native tools to access files, run commands, build and test the game. Claude Code and ACP work independently of the Codex CLI. QuestBoard schedules jobs, records deliveries, manages Git commits and validates changes. Dedicated board tools provide ticket data, attachments, instructions and grants.

Read the ticket at the start of each turn. The `grant` includes network permission, reserved paths and the editor slot. Codex and Claude Code can analyze in a read-only phase and then request write access and the editor slot. With both grants, they can use configured extra folders. ACP reserves resources for the whole job at dispatch. Agents that advertise [additional workspace roots](https://agentclientprotocol.com/protocol/v1/session-setup#additional-workspace-roots) receive the current directory grants on session creation or load.

Providers manage their native tools, subagents and extensions. Subagents work within the parent agent's grant for the current turn. See [Discuss ideas](guide.en.md#discuss-ideas) for chat editing rules.

**Use trusted agents and projects only.** Native shell and plugin access depends on the provider's settings and the system account. Path locks and editor slots coordinate jobs. They cannot intercept individual tool operations. Configure the provider and operating system if you need enforced restrictions on files, commands or network access. Tickets, attachments, code and tool output may reach the provider. To launch clients yourself, see [external MCP claims](MCP.md#english).

### ACP connection errors and retries

QuestBoard retries explicit transient network failures at startup at most twice, after 2 and 5 seconds. Once a prompt has been sent, retries require a resumable session, a confirmed failure and no ticket read or execution activity. Stop cancels a pending reconnect on a running job. Authentication failures, rate limits, quota errors, ambiguous disconnects and tool activity prevent automatic replay.

The board displays fixed error categories only. For an empty Antigravity turn it checks the tail of the current process's default log for failed model initialization. Custom log paths or changes to the log format may prevent this diagnosis.

### Add an ACP agent

Choose a trusted local [Agent Client Protocol v1](https://agentclientprotocol.com/protocol/v1/initialization) stdio agent that accepts per-session MCP servers. Sign in and review its native tool permissions. The agent must provide its own project tools. QuestBoard does not forward `fs/*` or `terminal/*` requests.

Create `runners.json` in this instance’s data directory (`data/` by default, `data-preview/` for previews). Use the [JSON example above](#添加-acp-代理). Replace `command` with the absolute executable path. Supply any required ACP launch arguments individually in `args`. Keep tokens out of arguments and local settings out of version control.

Restart this instance, select **Studio ACP** on a ticket, assign resources for the whole job and dispatch. Confirm the agent can work autonomously before dispatch.

When an ACP agent requests approval, QuestBoard selects `allow_once` only for requests within the scope of the active session and turn. QuestBoard never grants permanent approval. The provider controls tools that run without requesting approval.

ACP uses the agent’s default model. Use distinct IDs for multiple agents and `limit` to cap concurrent jobs per provider. Set `resume: true` only if the agent supports [session/load](https://agentclientprotocol.com/protocol/v1/session-setup) and rebinds current tools on resume. Resumed jobs still reserve resources for the whole job. Invalid definitions or duplicate IDs prevent startup. `agents.json` is reserved for manual external MCP queues.

#### Connect Google Antigravity

Install and sign in to the [official Antigravity CLI](https://antigravity.google/docs/cli/acp/) as the user running QuestBoard. Check [`agy login --status`](https://antigravity.google/docs/cli/reference/). QuestBoard reuses that login and starts [`agy acp --disable-telemetry`](https://antigravity.google/docs/ide/extensions/acp/) for you.

Restart QuestBoard. It automatically registers the CLI found on PATH, in `%LOCALAPPDATA%\agy\bin` on Windows or in `~/.local/bin`. An automatically detected CLI uses the board's concurrency settings. The optional `"limit": 1` in the example restricts this provider to one job at a time. Omit it to use the board's settings.

**Optional override.** Add [the `acp.antigravity` entry above](#接入-google-antigravity) to `runners.json`, preserving other agents. Replace `command` with the absolute path to the `agy` executable. Restart this board, select **Google Antigravity** on a ticket and dispatch.
