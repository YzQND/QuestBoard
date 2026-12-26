[中文](#中文) · [English](#english)

# QuestBoard MCP

## 中文

让外部 Agent 通过本机 MCP 客户端领取和交付需求。QuestBoard 记录接单、进度和结果，外部客户端负责启动 Agent、选择模型、授权游戏目录和运行引擎。MCP 走手动接单流程，不会自动创建 Git 工作区、修改工程权限或启动模型。

### 接入一个客户端

1. 启动这份 QuestBoard，使用同一份安装目录的 `node agent.mjs projects` 确认项目编号。新建或编辑待接单需求，将 Agent 平台设为 **MCP**。
2. 在外部客户端中打开获准的游戏目录，检查文件、网络和执行权限。请给每个独立 Agent 使用单独的 MCP 进程。
3. 在客户端添加本地 **stdio** 服务。以下是常见配置格式。将 `<QUESTBOARD>` 换成 QuestBoard 安装目录的绝对路径，替换示例编号和接单人。客户端的配置文件名和顶层字段可能不同。

```json
{
  "mcpServers": {
    "questboard": {
      "command": "node",
      "args": ["<QUESTBOARD>/mcp.mjs", "--project", "1", "--actor", "River Artist", "--ticket", "42"]
    }
  }
}
```

客户端应直接启动 `node`，标准输出只传协议消息。`--project` 和 `--actor` 必填。`--ticket` 将范围缩小到一条需求，去掉它即可处理项目内同一队列的多条需求。使用本地预览时，桥接进程自动跟随预览端口。自定义端口时，请给客户端进程传入与看板一致的 `QUESTBOARD_NEXT_PORT`（预览）或 `QUESTBOARD_PORT`（常规）。常规安装也接受本机 HTTP 地址 `QUESTBOARD_URL`。

### 按需求选择不同客户端

只有一个外部平台时直接使用内置的 `mcp`。需要区分多个外部客户端时，在这份看板的**数据目录**中创建 `agents.json`，例如常规安装的 `data/agents.json` 或预览的 `data-preview/agents.json`。文件可使用以下格式。

```json
{
  "mcp": {
    "art": "Art Agent",
    "code": "Code Agent"
  }
}
```

看板下次启动时读取配置。为美术需求选择 **Art Agent**，给对应客户端的 `args` 追加 `"--provider", "mcp.art"`。程序需求可选择 **Code Agent**，对应客户端使用 `mcp.code`。队列名以小写字母开头，最多 32 个小写字母、数字、短横线或下划线。这份配置只保存显示名称和队列标识，别写入命令或凭据。

**每个客户端只能通过这些工具领取其队列的需求和未指定平台的需求。** 默认 `mcp`、`mcp.art`、`mcp.code` 彼此独立。明确指派给 Codex 的需求不会出现在 MCP 队列中。队列名和接单人用于分配工作，不能认证本机进程。只在可信电脑上运行，按需限定 `--ticket`，在客户端保留对敏感操作的人工确认。外部客户端可能把读取的内容发给其模型服务，接入前请检查数据范围。

### 一次交付

可将以下说明交给已配置好的 Agent，将编号换成你的需求编号。

> 先用 questboard_read 读取需求 42，核对项目、开发引擎、历史、验收标准和工程目录，按需用 questboard_image 查看附件。使用读到的 revision 调用 questboard_claim。只有确认领取成功后才可按工程规范改动文件。长任务按时汇报进度并续期。完成后提交实际结果与验证记录，等待人工验收。遇阻时停止改动，说明已做工作并释放需求。

| 工具 | 参数示例 | 作用 |
| --- | --- | --- |
| `questboard_list` | `{}` | 按优先级列出候选项，每页 25 条。可用 `page` 翻页。 |
| `questboard_read` | `{"ticket":42}` | 读取未分派的待接单需求或此进程持有的需求。用结果中的 `before` 翻阅更早动态。 |
| `questboard_image` | `{"ticket":42,"image":3}` | 查看与这条需求或其动态关联的图片。 |
| `questboard_claim` | `{"ticket":42,"revision":1}` | 按最近读取的版本领取，服务端会再次核对状态和资源锁。 |
| `questboard_progress` | `{"ticket":42,"text":"完成初稿"}` | 记录进度并续期。 |
| `questboard_heartbeat` | `{"ticket":42}` | 只续期。 |
| `questboard_submit` | `{"ticket":42,"text":"完成场景","verification":"已运行关卡"}` | 提交文字结果和实测记录，进入待验收。 |
| `questboard_release` | `{"ticket":42,"text":"缺少素材"}` | 退回待接单，说明可省略。 |

候选列表不提供资源预留。绑定工程的手动接单需独占工程和相应编辑器通道。有在途独立工作区的需求继续在控制中心处理。接单凭据只保存在该 MCP 进程的内存中。**在 `leaseUntil`（毫秒时间戳）前续期**，每次续期 60 分钟。如果断连、进程退出或领取结果不明确，立即停止写入并查看看板。原进程丢失时，租约过期后凭据失效。若已绑定工程，由负责人核实旧进程已停止写入，再从控制中心释放工程。未绑定工程的需求自动回到队列。提交或释放后，不能继续使用本次租约。MCP 工具不提供本地文件读取、上传、验收或调度管理。

## English

An external agent can use QuestBoard tools through a local stdio MCP client. The client runs the model, grants access to the game folder and runs the engine. The board records a manual claim and tracks progress through human review. This workflow does not create a Git worktree or manage the client's permissions.

### Connect a client

1. Start this copy of QuestBoard and run `node agent.mjs projects` from the same installation to find your project ID. Select **MCP** on a new or open ticket.
2. Open the authorized game directory in the external client. Check its file, network and execution permissions. Use a separate MCP process for each independent agent.
3. Add a local **stdio** server using the JSON example at the top of this page. Replace `<QUESTBOARD>` with the absolute path to the installation and adjust the IDs and actor. Your client may use different top-level configuration keys. Launch `node` directly to keep stdout reserved for protocol messages.

The equivalent command from the QuestBoard directory is shown below.

```sh
node mcp.mjs --project 1 --actor "River Artist" --ticket 42
```

Both `--project` and `--actor` are required. Omit `--ticket` for project-wide access to this queue. The bridge follows the local preview marker. If the board uses a custom port, pass the matching `QUESTBOARD_NEXT_PORT` for previews or `QUESTBOARD_PORT` for regular installations to the client process. Regular installations also accept a loopback HTTP `QUESTBOARD_URL`.

### Route individual tickets

Use the built-in `mcp` queue for a single client. To address clients separately, add `agents.json` in the board's data directory, usually `data/` or `data-preview/`. For example, use `{"mcp":{"art":"Art Agent","code":"Code Agent"}}`. Queue keys start with a lowercase letter and allow up to 32 lowercase letters, digits, hyphens or underscores. Keep credentials and commands out of this file.

On the next board startup, choose **Art Agent** on an art ticket and append `"--provider", "mcp.art"` to that client's `args`. Select **Code Agent** on another ticket and use `mcp.code` in the other client. Each bridge can claim **its own queue plus tickets with no platform selected**. The default `mcp`, `mcp.art` and `mcp.code` queues are distinct. Codex assignments are excluded.

Queue and actor names are routing labels. They do not authenticate local users. Use a trusted computer, scope to a single ticket when practical and keep approval prompts enabled for sensitive actions. Check what ticket content and images your client shares with its model service.

### Use the tools

| Tool | Example arguments | Effect |
| --- | --- | --- |
| `questboard_list` | `{}` | Browse open candidates by priority. Use `page` for later pages of 25. |
| `questboard_read` | `{"ticket":42}` | Read an open or owned ticket. Use `before` from the response for earlier history. |
| `questboard_image` | `{"ticket":42,"image":3}` | View an image attached to this ticket or an event in its history. |
| `questboard_claim` | `{"ticket":42,"revision":1}` | Claim the revision you read. The board checks the current status and resource locks. |
| `questboard_progress` | `{"ticket":42,"text":"Draft ready"}` | Record progress and renew the lease. |
| `questboard_heartbeat` | `{"ticket":42}` | Renew without adding an event. |
| `questboard_submit` | `{"ticket":42,"text":"Scene ready","verification":"Ran level"}` | Submit a text result and actual checks for human review. |
| `questboard_release` | `{"ticket":42,"text":"Missing assets"}` | Return the ticket to the queue with an optional note. |

Check the project, engine, history, acceptance criteria and game folder before starting. **Wait for a confirmed claim before editing files.** Listing does not reserve work. Manual claims on linked projects require exclusive access to the project and its editor channel. Use Agent Center for tickets with an outstanding isolated workspace.

The lease stays in memory in the claiming process. Renew before `leaseUntil` (Unix milliseconds). Each renewal grants another 60 minutes. Stop editing and check the board if the connection drops, a lease fails or a claim outcome is unclear. If the process exits, wait for the lease to expire before reclaiming. Submission or release ends the lease. These tools cannot read local files, upload attachments, accept tickets or control scheduling.

### 协议 / Protocol

The bridge implements the MCP tools subset over [stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio). It supports the [2026-07-28 per-request protocol](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) and the [initialize handshake](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) for `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`. Run `node --test mcp.test.mjs` for an isolated local protocol and ticket workflow test.
