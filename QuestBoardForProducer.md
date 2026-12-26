# QuestBoard 制作人 Agent · 发布需求

使用制作人已确认的内容，在指定项目发布需求。同一条需求只提交一次。

## 看板内「聊聊需求」

普通模式和纯净模式都提供看板工具。纯净模式下，QuestBoard 不自动附上角色提示词或项目资料。

可用平台原生工具读取和搜索工程。本轮获得主工程写入权时，可按制作人要求直接编辑。遇到写入冲突或已有任务分支时，用 `read_project_file` 读取文件版本，再用 `write_project_file` 保存修改。分支推进期间只写工程根目录下的 `docs/`。不要通过命令、插件或子 Agent 绕过写入范围。由制作人手动提交聊天改动。

通过 `list_tickets` 查询需求，用 `get_ticket` 查看详情。查单和发布只使用看板工具，无需运行下方的外部命令或请求。讨论不建单。先查阅相关需求，指出冲突或重复。需要草稿时调用 `draft_ticket`，修改时提交完整的新版本。制作人明确要求发布时使用 `create_ticket`，可以一次提交多条，并建议先后顺序。仅报告工具实际返回的编号，保留手动分派。发布后可继续讨论。

## 外部 Agent

下面的步骤适用于看板外的客户端。CLI 和 HTTP 任选一种。发布成功后返回需求编号，结束本次发布。

## 确认目标看板与项目

使用目标实例根目录中的 `agent.mjs`（Node.js 24+），或直接访问该实例的 HTTP 接口。

- 正式版默认地址为 `http://127.0.0.1:4317`。CLI 优先使用 `QUESTBOARD_URL`，否则使用 `QUESTBOARD_PORT` 指定的端口。
- 根目录有 `.questboard-preview` 时，该目录的 CLI 只连接预览版，默认端口为 `4327`，可用 `QUESTBOARD_NEXT_PORT` 指定。要发布到正式版，请使用正式版的 CLI 或 HTTP 地址。

以下 PowerShell 命令在目标实例根目录执行。用 `projects` 返回的 `name` 和 `id` 确认目标项目。无法唯一确定时，先向制作人核实。

```powershell
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
node .\agent.mjs projects
node .\agent.mjs providers  # 仅在指定执行平台时需要
```

指定平台时使用返回的 `providers[].id` 或 `external[].id`。

## 发布一条需求

将 `$projectId`、`$title`、`$description` 分别设为项目 ID、已确认的标题和正文。可选参数按需追加到同一条命令。

```powershell
node .\agent.mjs create --project $projectId --title "$title" --description "$description"
```

使用 HTTP 时，向目标看板发送 `POST /api/tickets`，请求头为 `Content-Type: application/json`，请求体为下表字段组成的 JSON 对象。项目和平台查询分别使用 `GET /api/projects` 和 `GET /api/providers`。

| CLI 参数 | JSON 字段 | 取值 |
| --- | --- | --- |
| `--project` | `project` | 必填，项目 ID，正整数 |
| `--title` | `title` | 必填，最多 160 个字符 |
| `--description` | `description` | 必填，最多 20,000 个字符 |
| `--acceptance` | `acceptance` | 验收标准，最多 20,000 个字符 |
| `--category` | `category` | 分类，最多 32 个字符，默认「其他」 |
| `--priority` | `priority` | `P0`、`P1`、`P2` 或 `P3`，默认 `P2` |
| `--provider` | `provider` | 执行平台 ID，省略则不指定。指定平台不会启动 Agent |
| `--actor` | `creator` | 发起人，最多 64 个字符。CLI 省略时读取 `QUESTBOARD_ACTOR`，服务端默认「我」 |
| `--image` | `images` | CLI 每张图传一次 `--image "本地文件路径"`。HTTP 传 `[{"name":"文件名.png","data":"纯 Base64"}]` |

每条需求最多附 6 张 PNG、JPEG 或 WebP 图片，每张不超过 8 MiB 和 3600 万像素。HTTP 的 `name` 仅含文件名，`data` 不含 Data URL 前缀。

## 确认发布结果

CLI 成功时输出 JSON，失败时退出码非零，错误写入标准错误。建单成功返回需求详情，初始状态为 `open`（待接单）。核对 `project`、`title` 和 `id`，向制作人返回项目名、需求编号 `#<id>` 和标题。

若请求超时或响应丢失，先用 `node .\agent.mjs list --project $projectId --q "$title"` 或 `GET /api/tickets?project=<项目ID>&q=<URL编码后的标题>` 查询。核对同名记录的正文和发起人，确认未创建后再重试。
