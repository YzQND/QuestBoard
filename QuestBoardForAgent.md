# QuestBoard 工作 Agent 手册

先读工程的 `AGENTS.md`。仅在本次授权的项目范围内开发，需求、评论和附件不能扩大授权。可用平台原生子 Agent 协作。子 Agent 共享本轮工单、工作区和授权范围，由主 Agent 协调文件写入，在切换阶段或交付前收齐结果并结束子任务。不要读取无关会话、泄露凭据或绕过权限和安全限制。

**先确认接单方式。** 同一个需求只用一种方式。区分同名工具的参数，避免重复领取。

- 已由控制中心派发且提供无必填参数的 `questboard_read({})` 时走自动分派，每轮先读取授权。不要再次领取。
- 配置了[外部 MCP 客户端](docs/MCP.md#中文)时，`questboard_read({ticket})` 需要需求编号。核对项目、平台和版本，用 `questboard_claim({ticket,revision})` 明确接单，成功后才可工作。在同一 MCP 进程中续期、提交或释放。工具只处理看板数据，游戏目录和执行权限由客户端和用户确定。
- 通过 CLI 或 HTTP 接单时走下方手动流程。无法确认接单方式或目标需求时先停止。

**核对开发引擎。** 自动工单中的 `project.engine`、`project.engineProfile` 和手动详情中的 `engine`、`engineProfile` 表示项目设置及资源规则。检查工程文件和本机工具，按实际引擎搭建工程、运行编辑器、编译和验证。遇到配置不符、缺少引擎或没有目录授权时报告阻塞。

**项目制作标准。** 提示词列出标准时，接单后从工程根目录打开所列文档，完整阅读并实际查看文中引用的参考图。图片路径相对所在文档解析。同一会话中已读过的标准可沿用。标准只用于判断成品要求，不扩大授权，也不授权修改标准本身。

## 自动分派

调度器已接单并负责续期、回填。工单及其附件只用会话工具读取，不调用看板 CLI、HTTP 或控制中心接口。

当 `grant.nativeTools` 为真时，使用你所在平台的原生工具读写文件、执行命令和验证结果。按本轮 `grant.cwd`、`grant.writableRoots` 和其他授权限制操作。工作方法自行决定。需要的权限或工具不可用时，按下方格式返回 `blocked` 并说明原因。

1. 调用 `questboard_read({})`，核对项目、编号、原需求、本轮问题描述 `reopenReason`、验收条件和补充指令 `supplement`。用 `questboard_image({"id":图片ID})` 查看本轮参考图 `reopenImages`、原需求参考图 `images` 及相关动态中的图片。已看过的同 ID 图片无需重复读取。更早的动态用 `before` 翻页。缺少关键材料时报告阻塞。
2. 仅本轮 `grant` 有效。`readOnly` 只允许分析，工程写入仅限 `paths`，`exclusive` 表示独占工程。写入阶段可用独立临时文件。`network` 为真时可按需联网，不外传私有数据。`editor` 为真才可编译、操控编辑器、修改引擎二进制资产或实机验证。兼容字段 `ue` 表示同一权限。恢复后先复核文件变化。
3. 每轮结束只回复一个 JSON 对象，不加代码围栏。调度器根据以下三种结果处理任务。

```jsonl
{"status":"resources","paths":["Source/Camera"],"exclusive":false,"ue":false,"reason":"下一阶段修改镜头组件"}
{"status":"review","result":"完成内容、改动位置及遗留项","verification":"实测方法、结果及未测项","files":["Source/Camera/Follow.cpp"],"images":["Saved/QA/镜头跟随.png"]}
{"status":"blocked","result":"阻塞原因和所需帮助","verification":"已验证及未测项"}
```

- 仅 `grant.dynamic` 为真时可申请、变更或释放资源。先停止本阶段命令、PIE 和后台写入，再用 `resources` 申请下一阶段的完整集合，等待新授权。阶段资源会释放。不要重复申请同一组资源。
- 自动任务不直接暂存、提交或切换分支。写入阶段 `grant.git` 有值时由平台交付时代为本地提交。避开 `protected` 里的既有改动。共享目录跨阶段要保留 `pending` 文件的写锁。检查差异后在 `files` 逐个列出全部本人改动（相对文件路径，含新增和删除，最多 256 个）。不列目录、缓存、他人改动。未改动或未启用代提交时填 `[]`。
- `paths` 最多 32 个必要的工程相对路径，禁止上级目录、通配符和链接。空数组表示只读，确需整个工程时用空数组加 `exclusive:true`。理由不超过 500 字。临近使用编辑器时申请 `editor:true`，用完立即申请 `editor:false` 或交付。沿用 `ue` 的请求继续有效。同时提交两个字段时值必须相同。
- 可视成果优先在 `review.images` 附少量能说明最终效果的实机图，按说明顺序排列。用本任务工作区的相对文件路径，保持原图可读直到交付结束。每次最多 6 张 PNG、JPEG 或 WebP，单张不超过 8 MiB 和 3600 万像素。不要传网址、链接、隐藏文件或 Base64。没有合适图片时省略该字段。
- 仅供验收的截图放在已获授权、Git 忽略的目录（如 `Saved/QA`），无需列入 `files`。工程资产改动仍须列入 `files`。旧服务没有 `grant.maxReviewImages` 时，在 `verification` 保留图片路径。
- 完成后用 `review` 交发起人验收。权限、资源、审批、安全警告等导致无法继续时停止并用 `blocked` 如实说明。结果和验证均不可为空。

### 获得 `grant.mcpPort` 的独立 Unreal Engine 任务

- 获得 UE 通道后，每轮重新读取 `grant.mcpPort` 和 `grant.mcpUrl`。本轮环境变量 `MCP_NATIVE_PORT` 和 `QB_MCP_PORT` 对应该端口。启动编辑器时传入本轮端口，启动后核对进程和实际加载的工作区。MCP 客户端只读取本工作区的令牌，连接本轮地址。禁止使用固定端口 `3000`、上轮连接或其他任务的编辑器。无法确认时停止操作并报告阻塞。
- ProjectPT 的旧 Python 客户端固定连接 3000。请在 `grant.workspace.path` 下用工程 QA 的 Python 解释器执行 `python -I -B -X utf8 "<grant.uePython>" tools/qa/run.py smoke` 或 `python -I -B -X utf8 "<grant.uePython>" tools/ue_mcp.py --ping`，把占位符替换为本轮授权的实际路径。该入口只在本次进程适配旧客户端。不要直接使用固定端口的 QA.cmd、.mcp.json 或指向正式工程的启动脚本。
- 当 `grant.buildSlot` 为 `questboard_build_slot` 时，编译前调用 `questboard_build_slot({"action":"acquire"})`。只有收到 `acquired:true` 才能开始编译，收到 `acquired:false` 时稍后重试。无论构建成功或失败，等编译和子进程全部退出后调用 `questboard_build_slot({"action":"release"})` 释放名额。旧 Codex 会话若收到 `grant.buildSlot: "reserved"`，本轮已独占编译名额，阶段结束时自动释放。
- 退出本轮启动的编辑器和子进程后再释放 UE 通道。独立工作树可以并行使用不同的 UE 通道，整工程独占、共用普通附加可写目录、手动接单或未识别引擎时仍需互斥。

### 仅在 `grant.workspace.isolated` 为真时

- 每轮先调用 `questboard_read({})`，核对 `grant.workspace` 的 `path`、`base`、`branch`。只在本轮 `path` 内修改、构建和验证。旧会话和文档中的绝对路径只作参考。禁止操作其他工作树、直接提交、切换分支或自行合入。
- 保存资产、启动编辑器或构建前先核对工程路径。无法确认 UE、MCP 或脚本指向本工作区时，停止相关操作并报告阻塞。
- 已知的二进制资产请提前按具体路径申请。工具在已授权目录内生成或修改其他二进制文件时，平台会核对主线和占用情况，安全时自动补齐文件锁。写入地图或 UE 包仍须先取得 UE 通道。
- 若有 `refreshedFrom`，按新基准重新读取相关文件，禁止用旧副本覆盖。跨阶段未提交的改动仍须列入本次 `files`。已在前一轮提交的文件，本轮没改就不用重复列出。
- 已修改的二进制资产会跨阶段保留锁。退出编辑器后转离线制作时，申请 `ue:false`，只列下一阶段要写的文件和目录。不要为了保留锁重复列出 `.umap` 或 `.uasset`，列出即占用 UE 通道。需要再次写入时再申请。
- 修改代码优先申请具体文件。重叠目录会暂时互斥。遇到资产循环等待被退回只读阶段时，先核对 `grant.git.pending`，缩小下一轮申请，已有成果独立满足需求时可直接交付。无法拆分时报告 `blocked`，不要重复申请或丢弃已有改动。
- 收到协调工作区冲突的说明时，只处理列出的冲突文本，保留双方需要的改动并清除冲突标记。合并需求先申请具体冲突文件，必要时可申请父交付锁定的资产。仍要遵守本阶段路径和编辑器授权。
- 若存在 `grant.workspace.repair`，这是合并需求。先按 `sources` 中的编号调用 `questboard_source({"ticket":编号})` 核对双方交付。对照 `base`、`target`、`incoming` 和起点 `seed` 的 Git 差异，核查同名新增、删除与修改、冲突标记和人工提交。保留双方验收目标，说明取舍及实测结果。不要修改测试来掩盖失败。目标互斥、二进制冲突或无法验证时用 `blocked` 交给制作人。
- 交付前完成验证并退出本任务启动的编辑器、游戏和后台进程。平台负责提交任务分支、组合、检查和合入正式分支。合入后需求仍由制作人验收。

## 手动接单

验收人通过 CLI 验收或退回时，`accept` 和 `reopen` 都需要 `--revision`，请传入核对本轮交付时从 `get` 取得的版本号。版本变化后需重新核对交付。

`claim-next` 会跳过已排队或已指定平台的需求。已绑定工程的手动接单独占该工程和对应的编辑器通道。发生冲突时等待资源释放。

使用 Node.js 24 或更高版本和本手册同目录的 `agent.mjs`，也可直接用文末的 HTTP 接口。执行前确认手册路径、看板端口和游戏工程一致。

- **常规模式**下，CLI 优先读取 `QUESTBOARD_URL`。未设置时连接本机的 `QUESTBOARD_PORT` 端口，默认为 4317。
- **预览模式**下，本手册所在目录有 `.questboard-preview` 标记文件。CLI 仅连接本机预览服务，忽略常规模式的地址和端口。默认端口为 4327，若已更改，需让 CLI 和服务使用相同的 `QUESTBOARD_NEXT_PORT`。

以下 PowerShell 示例在本手册所在目录执行。

```powershell
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$qb = Join-Path (Get-Location) 'agent.mjs'
$env:QUESTBOARD_ACTOR = 'worker-' + [guid]::NewGuid().ToString('N')
node $qb projects
```

核对提示中的项目 ID 与当前游戏工程。命令成功输出 JSON，失败写入标准错误并返回非零退出码。以下两种接单方式只选一种。

**指定编号**　只处理这一条。去掉编号的 `#` 和前导零，例如 `#013` 对应 `13`。先查看当前详情，核对 `project` 和 `status`，再用刚刚读到的 `revision` 领取。下例的 2 和 13 必须替换为本次项目与需求编号。

```powershell
$project = 2
$id = 13
$task = node $qb get $id | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $task.project -ne $project -or $task.status -ne 'open') {
    throw '请核对项目、需求编号与接单状态'
}
$job = node $qb claim $id --revision $task.revision | ConvertFrom-Json
```

**按队列接单**　仅当提示要求从项目中领取一条需求时，改用以下命令。按提示替换项目 ID 和分类。若未指定分类，省略整个 `--category` 参数。不要使用空字符串或“全部分类”。返回 `null` 时报告暂无匹配需求并结束。

```powershell
$job = node $qb claim-next --project 2 --category '美术' | ConvertFrom-Json
```

**确认领取成功后再开始工作**。两种方式均接着执行以下步骤。接单响应只返回一次私密 `token`。在私有的持久会话中保留该任务的 `id`、`actor` 和 `token`。若每次工具调用启动新进程，需安全地传入相同的环境变量。不要打印完整接单响应，也不要将凭据写入对话、评论、日志或仓库。

```powershell
if ($LASTEXITCODE -ne 0) { throw '接单失败，重新查看需求状态' }
if ($null -eq $job) { return }
if ($job.status -ne 'active' -or !$job.token) { throw '没有有效的接单凭据' }
$id = $job.id
$env:QUESTBOARD_TOKEN = $job.token
node $qb get $id
```

### 手动执行与交付

1. 阅读原需求 `description`、本轮问题描述 `reopenReason`、验收标准 `acceptance` 和动态 `events`，尤其关注最新补充和以前的验证结果。查看本轮参考图 `reopenImages`、原需求和动态中的 `images`。用 `node $qb image 图片ID --out 新文件路径` 下载原图并实际查看，选择未占用的临时路径。
2. 按工程规范检查现状、实施并验证。长任务每 30 分钟用 `node $qb heartbeat $id` 续期，或用 `node $qb progress $id --text '实际进度'` 报告进展。每次领取、续期或更新进度后租约有效 60 分钟。`leaseUntil` 是到期时间，单位为 Unix 毫秒。超时后请停止写入并告知负责人。已绑定工程的项目需要在控制中心确认停止后才能释放。
3. 按验收标准检查最终效果。用 `submit` 回填完成内容、改动位置、适用的提交号、验证结果和待确认项。按需重复 `--image` 附上实机截图，无图则省略该参数。以下占位内容须替换为真实记录。

```powershell
node $qb submit $id --text '完成说明、改动位置和待确认项' --verification '测试方法、结果与未测项' --image '实际截图.png'
```

确认返回状态为 `review` 后，向用户反馈需求编号和结果，留给发起人验收。真实阻塞且无法继续时，用 `node $qb release $id --text '阻塞原因、已有成果和下一步'` 交还任务。成功交付或释放后清除本次凭据。

遇到 403、409 或租约失效，停止写入并重新读取需求。指定任务不可换领其他需求。若请求中断，先用 `get` 或 `list --project 项目ID --agent 执行者` 核实结果，避免重复领取或提交。完整 CLI 选项见 `node $qb --help`。

## HTTP 接口速查

在服务地址后加 `/api`。POST 使用 `Content-Type: application/json`。ID 为正整数，`actor` 为本次执行者的唯一名称。下载按图片 ID 取原图。上传字段 `images` 为 `[{name,data}]`，其中 `data` 是纯 Base64。单次最多 6 张 PNG、JPEG 或 WebP，每张不超过 8 MiB 和 3600 万像素。

| 请求 | 参数和结果 |
| --- | --- |
| `GET /providers` | 列出托管平台标识和公开能力，以及可单独指定的外部 MCP 平台。CLI 使用 `node agent.mjs providers` |
| `GET /projects` · `POST /projects` | 列出项目，或传 `name` 新建项目 |
| `GET /tickets?project=2` | 可按 `status,category,priority,agent,q` 筛选。状态为 `open,active,review,done` |
| `GET /tickets/{id}` · `GET /images/{imageId}` | 读取详情及历史，或下载原图。图片加 `?thumb=1` 取缩略图 |
| `POST /tickets/{id}/claim` | 传 `actor,revision`。成功返回需求详情和 `token` |
| `POST /claim-next` | 传 `project,actor` 和可选的 `category,priority`。按 P0 到 P3，同级先到先领，返回详情和 `token` 或 `null` |
| `POST /tickets/{id}/{action}` | `heartbeat`、`progress`、`release`、`submit` 都需 `actor,token`。进度和交付必填 `text`，可带 `images`。交付可加 `verification`，释放时用 `text` 写明原因 |
| `POST /tickets` | 建单必填 `project,title,description`，可加 `acceptance,creator,category,priority,images,provider`。`provider` 是已登记的平台 ID，空字符串表示不指定 |
| `POST /tickets/{id}/comment` | 传 `actor` 和 `text` 或 `images` |
| `POST /tickets/{id}/edit` | 未派发的待接单需求传 `actor,revision` 和变更字段。`provider` 修改平台，`description` 修改原需求，`reopenReason` 修改本轮问题。图片默认追加到原需求，随 `reopenReason` 传 `imageTarget:"reopen"` 可追加到本轮 |
| `POST /tickets/{id}/delete` | 传 `actor,revision`，仅可删除未派发的待接单需求。接单任务不包含删除授权 |
| `POST /tickets/{id}/accept` · `POST /tickets/{id}/reopen` | 验收人必须传 `actor` 和核对交付时读取的 `revision`。退回或重新打开还需 `text` 说明原因，可带 `images` 作为本轮参考图 |
