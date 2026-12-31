# 层间契约 v1（8.1 契约阶段）

状态：**已冻结（2026-12-29，审计修订 1；限时待办为向后兼容的增量扩展，`schema_version` 仍为 1）**  
适用范围：Java 后端与 Electron 桌面端之间的本地 HTTP JSON 接口。  
规范文件：[schemas/v1.schema.json](schemas/v1.schema.json)（JSON Schema Draft 2020-12）  
共享样例：`fixtures/`  
契约测试：`test/contract.test.mjs`

本目录是前端 mock、Java 接口实现和两端口径测试的唯一数据契约来源。后续实现不得各存一份 fixture；若需变更字段或语义，应先修改本目录并同步更新两端测试。

## 1. 运行契约测试

```bash
cd contract
npm install
npm test
```

Windows PowerShell 若拦截 `npm.ps1`，使用 `npm.cmd install` 与 `npm.cmd test`。测试使用 Ajv 2020-12 严格模式，校验全部 fixture、请求体，以及会被拒绝的非法样例。

两端 JSON Schema 校验都必须启用 `format` 断言；Java 端还要对 URI、日期等字段做解析校验，不能仅依赖正则。

## 2. 通用约定

- 所有 JSON 字段使用 `snake_case`。
- 所有 HTTP 响应都是 JSON，并统一使用包络：

```json
{
  "schema_version": 1,
  "data": {},
  "error": null
}
```

- 成功响应：`data` 非 `null`，`error` 必须为 `null`。
- 错误响应：`data` 必须为 `null`，`error` 为 `{ "code": "...", "message": "..." }`。
- `schema_version` 当前固定为 `1`。不兼容变更必须提升版本号。
- 所有响应对象和请求对象都拒绝未声明字段。
- 实体 ID 是正整数（`integer >= 1`）。
- 文本字段必须包含至少一个非空白字符；Java 端应去除首尾空白后再保存。
- 没有数据的快照字段为 `null`，不使用空字符串或 `0` 代替“不可用”。
- 列表按 Java 返回顺序展示；契约不承诺额外排序规则。

### 错误码

| HTTP 状态 | `error.code` | 场景 | fixture |
|---|---|---|---|
| 400 | `INVALID_REQUEST` | 请求 JSON 或字段校验失败、非法路径参数 | `error.invalid-request.json` |
| 401 | `UNAUTHORIZED` | 受保护端点的 `X-Briefing-Token` 缺失或错误 | `error.unauthorized.json` |
| 403 | `FORBIDDEN` | 请求携带了 `Origin`（跨来源浏览器请求/CORS 预检） | `error.forbidden.json` |
| 404 | `NOT_FOUND` | 任务、待办或未匹配路径不存在 | `error.not-found.json` |
| 409 | `GENERATION_IN_PROGRESS` | 已有 `queued`/`running` 生成任务，或生成锁被占用 | `error.generation-in-progress.json` |
| 500 | `INTERNAL_ERROR` | 未预期的服务端错误；错误消息不暴露密钥、token 或本机路径 | `error.internal.json` |

### 认证、请求来源与本地服务边界

- Java 服务只监听 `127.0.0.1`（默认端口 18080，可配置），不对外网开放。
- 本地令牌为 32 字节安全随机数的 64 位小写十六进制表示。打包运行时由 Electron 主进程在启动 Java 前生成，并通过子进程环境变量 `BRIEFING_LOCAL_TOKEN` 传入；开发期由两端启动环境配置同一个值。Java 只从该环境变量读取，缺失或格式错误时启动失败，不使用默认令牌。
- 除 `GET /api/health` 外，所有 `/api/*` 请求必须携带请求头 `X-Briefing-Token: <64 位小写十六进制>`。缺失或不匹配返回 401 `UNAUTHORIZED`，比较应使用恒定时间算法。
- 后端不启用浏览器 CORS 放行。任何 `/api/*` 请求只要携带 `Origin` 请求头（包括 `OPTIONS` 预检）一律返回 403 `FORBIDDEN`，优先于 401 判断；白名单当前为空。Electron 主进程使用不带 `Origin` 的原生 HTTP 客户端访问，因此按“无 Origin + 正确令牌”放行。
- 令牌只存在于 Electron 主进程、Java 后端和启动环境中；不进入渲染进程、`preload` 返回值、请求 URL、SQLite、fixture 或日志。`GET /api/health` 不要求令牌，但仍拒绝带 `Origin` 的请求。

## 3. 时间规则

### 3.1 时区与格式

- 业务时区固定为 `Asia/Shanghai`，调度、补跑判断、简报日期、待办日期和任务日期均按该时区计算，不读取操作系统默认时区。
- 所有时间戳字段必须为 ISO-8601 并带 `+08:00` 偏移，例如 `2026-12-29T08:00:31+08:00`；允许 1–9 位小数秒，不接受 `Z` 或其他偏移。
- 所有 `date` / `due_date` 为 `YYYY-MM-DD`，按 `Asia/Shanghai` 的自然日解释。
- 当前契约中的时间戳字段：`generated_at`、`published_at`、`updated_at`（天气、待办）、`aqi_updated_at`、`finished_at`、`created_at`（任务、待办）、`due_at`、`reminder_at`（限时待办）。
- 后端生成时间戳时使用带时区的当前时刻；不得把旧快照的 `generated_at` 改写为本次生成时间。

### 3.2 定时生成与补跑

- 每日晨报：08:00；每日晚报：18:00。Spring 调度规则为 `cron = "0 0 8,18 * * *", zone = "Asia/Shanghai"`。
- 应用启动时立即检查一次，之后每小时整点（`Asia/Shanghai`）检查一次；这覆盖合盖休眠后唤醒但应用未重启的情况。
- 检查时先确定“当前已到且最近的一个时段”：
  - 00:00–07:59：没有应生成时段；
  - 08:00–17:59：只有晨报；
  - 18:00–23:59：晚报。
- 若该最近时段当天还没有成功记录（`briefing` 自动记录的 `(date, slot)` 不存在或未成功），则补跑该时段；否则不执行。
- 因只检查最近时段，当天早晚两段都错过后只会补最近一段（晚报），不会连续生成两段。
- 同一时刻只允许一个生成任务处于 `queued` 或 `running`。定时、补跑或手动触发前都必须原子检查并占用生成锁；定时或补跑遇到占用时本次跳过，后续整点检查仍会按上述规则发现缺失并补跑。
- 自动生成任务以 `(date, slot)` 为幂等键；同一时段失败后的重试更新该时段记录，不插入重复时段记录。
- 手动刷新不属于晨报/晚报，不占用 `(date, slot)`，不阻止后续自动任务按计划执行。

### 3.3 内容时间窗

- 晨报与手动刷新：`published_at` 落在生成时刻向前 12 小时内（`[generated_at - 12h, generated_at]`）。
- 晚报：`published_at` 落在当日 08:00 至生成时刻之间（`[date 08:00, generated_at]`），均按 `Asia/Shanghai`。
- RSS 解析只使用 RSS/Atom 自带内容，不额外抓取网页正文；无法获得合法时间戳的条目不得进入摘要管线。

### 3.4 状态与旧快照判断

- `briefing` 快照存储状态允许 `generating / ready / failed`；`GET /api/briefing/latest` 只返回成功快照，所以响应中 `briefing.status` 固定为 `ready`。
- `last_attempt` 是所有生成任务中最近创建的一次（按 `created_at` 降序，相同则按任务 `id` 降序），状态取 `queued / running / succeeded / failed`：
  - `queued` / `running`：`finished_at = null`，`error = null`；
  - `succeeded`：`finished_at` 为时间戳，`error = null`；
  - `failed`：`finished_at` 为时间戳，`error` 为非空失败摘要。
- `is_stale = true` 当且仅当当前返回了成功快照、且最近一次尝试为 `failed`（此时必满足 `briefing.generated_at < last_attempt.finished_at`）。没有成功快照时 `is_stale` 恒为 `false`，失败由 `last_attempt` 表达。
- 若存在旧快照而 `last_attempt` 为 `queued` 或 `running`，`is_stale` 仍为 `false`，界面通过 `last_attempt.status` 展示“生成中”。
- JSON Schema 不能比较两个动态时间字段；时间先后属于服务端和契约语义测试必须校验的约束。Schema 另外禁止“无快照但最近尝试成功”和“有快照但 `last_attempt` 为 null”。
- 失败回退时必须保留旧快照原有 `generated_at` 和全部内容；界面提示“本次更新失败，当前显示的是上一份简报”。

## 4. 接口清单

| 方法 | 路径 | 成功状态 | 响应 `$defs` | fixture |
|---|---|---|---|---|
| GET | `/api/health` | 200 | `healthResponse` | `health.ready.json` |
| GET | `/api/briefing/latest` | 200 | `briefingLatestResponse` | `briefing-latest.ready.json`、`.manual.json`、`.evening.json`、`.running.json`、`.stale.json`、`.empty.json`、`.failed-no-snapshot.json`、`.running-no-snapshot.json` |
| POST | `/api/briefing/generate` | 202 | `briefingGenerateAcceptedResponse` | `briefing-generate.accepted.json` |
| GET | `/api/briefing/jobs/{id}` | 200 | `briefingJobResponse` | `briefing-job.queued.json`、`.running.json`、`.succeeded.json`、`.failed.json` |
| GET | `/api/todos` | 200 | `todoListResponse` | `todos.list.json`、`todos.empty.json` |
| POST | `/api/todos` | 201 | `todoResponse` | `todo.created.json` |
| PATCH | `/api/todos/{id}` | 200 | `todoResponse` | `todo.updated.json`、`todo.timed.json` |
| DELETE | `/api/todos/{id}` | 200 | `todoDeleteResponse` | `todo.deleted.json` |
| GET | `/api/todos/reminders/due` | 200 | `todoListResponse` | `reminders.due.json` |
| POST | `/api/todos/{id}/reminder-ack` | 200 | `reminderAckResponse` | `reminder.ack.json` |

- `GET /api/briefing/latest` 永远返回 200，不用 404 表示“暂无数据”。无成功快照时分三种情况：
  - 从未有任何生成尝试：`briefing: null`、`is_stale: false`、`last_attempt: null`（`briefing-latest.empty.json`）；
  - 已有失败尝试：`briefing: null`、`is_stale: false`、`last_attempt.status: "failed"`（`briefing-latest.failed-no-snapshot.json`）；
  - 尝试处于 `queued` / `running`：同样返回 `briefing: null`、`is_stale: false`，由 `last_attempt.status` 说明状态（`briefing-latest.running-no-snapshot.json`）。
- `POST /api/briefing/generate` 无业务请求体：可省略 body 或发送 `{}`；若发送 JSON，必须满足 `emptyRequest`。只要存在 `queued` 或 `running` 任务（或生成锁被占用），就必须返回 409 `GENERATION_IN_PROGRESS`，不排队、不重复创建任务。检查与创建 `queued` 任务必须原子完成，不能留下两个并发请求都返回 202 的窗口。
- `GET /api/briefing/jobs/{id}` 不存在时返回 404 `NOT_FOUND`。
- 待办接口均返回 200/201 的 JSON 包络；`DELETE` 不返回 204，以便统一包络。
- `GET /api/todos/reminders/due` 返回当前到期待提醒且未发送/未确认的待办数组（可能为空数组，仍为 200，复用 `todoListResponse`）；`POST /api/todos/{id}/reminder-ack` 无请求体，成功返回 `{ "id": <id>, "acknowledged": true }`（`reminderAckResponse`），待办不存在返回 404 `NOT_FOUND`，非法路径 ID 返回 400 `INVALID_REQUEST`。

### 请求体契约

限时待办是向后兼容的增量扩展：请求与响应中的 `due_at` 均为可选的可空时间戳；旧字段 `due_date` 继续保留。

`POST /api/todos` 使用 `todoCreateRequest`：

```json
{ "text": "写周报", "due_at": "2026-12-30T10:30:00+08:00" }
```

- `text` 必填且非空白。
- `due_at` 可省略或为 `null`；提供非空 `due_at` 时必须为带 `+08:00` 偏移的 ISO-8601 时间戳且晚于当前时刻（见 5.3）。
- `due_date` 为兼容旧客户端的日期字段（`YYYY-MM-DD`），可省略或为 `null`，此时行为与旧版本一致（不产生提醒）。
- `due_date` 与 `due_at` 不得同时出现在同一请求中（即使值为 `null`），否则 400 `INVALID_REQUEST`。
- 不接受 `done`；新待办固定 `done = false`。
- 可选 `reminder_mode`：`none` / `due` / `interval`。省略时，有 `due_at` 仍沿用 `due`（默认提前 15 分钟），只给 `reminder_interval_minutes` 时为 `interval`，否则 `none`。
- `due` 模式必须同时有 `due_at`，可用 `reminder_lead_minutes`（0–1440）覆盖提前量；`interval` 模式要求 `due_at` 为空，可用 `reminder_interval_minutes`（15–1440，默认 240）；`none` 不安排提醒。创建时 `reminder_lead_minutes` / `reminder_interval_minutes` 也允许显式 `null`（schema 与后端一致），语义等价于省略并使用对应模式默认值；`reminder_mode` 仍不允许 `null`。
- `interval` 可在无精确时间时使用，也可配 `due_date` 作为“仅模糊日期”的到期提示；不伪造 `due_at`。`reminder_at` 是下一次通知时刻。

`PATCH /api/todos/{id}` 使用 `todoPatchRequest`：

```json
{ "done": true }
```

- 只更新请求中出现的字段，至少提供一个字段（`text` / `done` / `due_date` / `due_at`）。
- `text` / `done` 不可设为 `null`；`due_date: null` 清除旧日期字段；`due_at: null` 清除截止时间并同时清空 `due_date`、`reminder_at` 及内部已发送提醒标记。
- `due_date` 与 `due_at` 不得同时出现在同一请求中（即使值为 `null`）。
- 还可提交 `reminder_mode` / `reminder_lead_minutes` / `reminder_interval_minutes` 修改提醒策略；`reminder_snooze_minutes`（1–1440）把下一次提醒**重新安排**为当前时间加若干分钟（不保证晚于原计划，因此不叫“延后”），**不改 `due_at`**，仅适用于已启用提醒的任务。
- **PATCH 的显式 null**：`reminder_lead_minutes: null` 清除自定义提前量，`due` 模式回落到服务端默认值；`reminder_interval_minutes: null` 清除自定义间隔，`interval` 模式回落到 240 分钟。目标模式不使用的旧字段可以直接用 `null` 清除（如 `{ "due_at": null, "reminder_mode": "interval", "reminder_interval_minutes": 60, "reminder_lead_minutes": null }`），不会被当成字段冲突；只有显式传入**非 null** 的旧模式数值才返回 400。`reminder_mode: "none"` 可同时传两个 null 清理旧覆盖值。
- **只有实际生效值变化才重排期**：`reminder_mode`、提前量、间隔（按模式默认值折算后的有效值）或 `due_at` 真正改变时才重算 `reminder_at` 并重置提醒确认状态；重发相同 `reminder_mode` / 提前量 / 间隔或相同 `due_at` 是 no-op，不重置已确认的 `due`。只改 `text` / `done` / `due_date` 不重排期，也不写回旧快照里的 `reminder_at`，所以不会覆盖并发 `interval` ack 已推进的下一次提醒。`due_at: null` 且未显式给 `reminder_mode` 时：带非 null `reminder_interval_minutes` 可隐式转 `interval`，否则为 `none`；推荐仍显式提交 `reminder_mode: "interval"`。
- 更新成功后返回完整待办对象。

响应中的 `todo` 对象必须同时包含 `due_date`、`due_at`、`reminder_at`（均可为 `null`），并可选包含 `reminder_mode`、`reminder_lead_minutes`、`reminder_interval_minutes`，格式见 5.3。旧夹具不带这三个新字段仍合法；新版后端会返回它们。

提醒待发送条件更新为：未完成、`reminder_at <= now`，且 `due` 模式尚未确认，或模式为 `interval`。`due` 确认后不再发送；`interval` 确认会推进 `reminder_at` 为 `now + interval`，到达前不再出现，重复确认幂等。完成/删除后不提醒，重新打开未完成任务若已到期仍可再次提醒（由原提醒策略与确认状态决定）。

## 5. 关键响应语义

### 5.1 `latest` 的选取规则与 `briefing` 快照

- `latest` 的成功快照候选来自自动记录 `briefings` 与手动版本 `briefing_versions` 中状态为 `ready` 的结果。按 `generated_at` 降序取最近一条；若 `generated_at` 完全相同，手动版本优先于自动记录；同类多条时取 `id` 较大者。
- 返回的 `briefing.date`、`briefing.slot` 跟随被选中快照本身：自动晨报 `morning`、自动晚报 `evening`、手动刷新 `null`，不允许字符串 `"manual"`。
- 示例时序：08:00 自动成功 → 14:30 手动成功 → 18:00 自动成功时，`latest` 返回的 `slot` 应依次为 `morning`、`null`、`evening`；若 18:30 再次手动生成但失败，则内容仍为 18:00 晚报、`is_stale: true`、`last_attempt: failed`。
- `weather`：天气源不可用时为 `null`；可用时包含 `city`、`temp`、`high`、`low`、`precip`、`updated_at`、`aqi`、`aqi_status`、`aqi_updated_at`。
  - 温度单位为摄氏度（°C），`precip` 为 0–100 的百分比；默认城市成都，具体经纬度和统计时间范围由配置冻结。
  - `aqi_status = "ok"` 时，`aqi` 必须为非负整数、`aqi_updated_at` 必须为时间戳。
  - `aqi_status = "unavailable"` 时，`aqi` 必须为 `null`，不得显示为 `0`；`aqi_updated_at` 可保留上一次成功时间或为 `null`。
- `news` 中每条的 `title`、`summary`、`source`、`url`、`published_at` 均必填。`url` 最终由 Java 从原始 RSS 条目回填，不使用模型生成的链接：先解析 URI，仅允许 `http`/`https` 并规范化为小写协议与小写 ASCII host（IDN 先转 punycode），其他协议一律丢弃。Schema 只接受规范化后的 DNS 主机名 URL：不支持 IPv6 字面量、userinfo、末尾点域名，显式端口必须为 1–65535；不满足的条目在回填前丢弃。
- `sources` 中每项：
  - `ok`：必须带 `items >= 1`，不得带 `error`；
  - `empty`：必须带 `items = 0`，不得带 `error`，表示来源正常但没有符合条件的内容；
  - `error`：必须带非空 `error`，如提供 `items` 只能为 `0`，表示来源暂时不可用。
- `briefing.status` 只描述该快照，固定为 `ready`；最近一次尝试成功或失败看 `last_attempt`，不要看 `briefing.status`。
- 快照中不包含待办；待办由独立 `/api/todos` 接口提供，待办提醒由本地模板按未完成数量拼接，不调用大模型。

### 5.2 生成任务

- `trigger`：`schedule`（定时）、`catchup`（启动/整点补跑）、`manual`（手动）。
- `manual` 任务的 `slot` 必须为 `null`；`schedule` / `catchup` 任务的 `slot` 必须为 `morning` 或 `evening`。
- `status` 为 `queued / running / succeeded / failed`，其 `finished_at` 与 `error` 配合规则同 3.4。
- 任务日期（`date`）按创建时刻的 `Asia/Shanghai` 自然日填写；手动任务也使用当前业务日期。
- 提交手动生成成功后固定返回 `202 Accepted` 和 `{ "job_id": <id>, "status": "queued" }`；客户端轮询 `/api/briefing/jobs/{id}` 直到 `succeeded` 或 `failed`。

### 5.3 待办与限时提醒

- 限时待办是对 v1 契约的向后兼容增量扩展（`schema_version` 仍为 `1`）：`todo` 对象新增必填可空字段 `due_at`、`reminder_at`；旧字段 `due_date` 保留用于兼容旧客户端与旧数据。
- `done` 为布尔值；`created_at` 首次创建时间；`updated_at` 每次实际更新后刷新。
- `due_at`：可选的限时截止日期时间，必须为 ISO-8601 且偏移固定为 `+08:00`（Asia/Shanghai，允许 1–9 位小数秒）；响应统一规范化为带毫秒的 `yyyy-MM-dd'T'HH:mm:ss.SSS+08:00`。创建待办或把 `due_at` 修改为新值时必须晚于当前时刻（严格大于）；未修改已有 `due_at` 的 PATCH（PATCH 未携带 `due_at`，或携带与现有值相同的 `due_at`）可保留已过去的截止时间。
- `reminder_at`：下一次提醒时刻，格式同 `due_at`（`+08:00`）。`due` 模式按 `due_at - reminder_lead_minutes` 计算（未显式提供时可用配置/环境变量 `BRIEFING_TODO_REMINDER_LEAD_MINUTES` 设默认，默认 `15`，合法范围 `0–1440`）；`interval` 模式由后端按创建/确认时刻加 `reminder_interval_minutes` 推进；`none` 为 `null`。新增 `reminder_mode`（`none/due/interval`）、可空 `reminder_lead_minutes`、可空 `reminder_interval_minutes`；旧无时间待办迁移后为 `none`，旧 timed 待办回填为 `due` 并根据两个既有时间戳的差值恢复实际提前量。
- `due_date` 兼容规则：
  - 设置 `due_at` 时，`due_date` 自动取 `due_at` 在 Asia/Shanghai 的日期（`YYYY-MM-DD`，跨日按上海时区计算）；
  - 只提交旧字段 `due_date`（不提交 `due_at`）时：若没有明确 `reminder_mode`，保持旧语义即 `none`、不提醒；若同时提交 `reminder_mode: "interval"`，可保存“仅有模糊日期 + 间隔提醒”，此时 `due_at` 为 `null`、`due_date` 保留；PATCH 只提交 `due_date` 不改已有 `due_at` / `reminder_at`；
  - 清除 `due_at`（显式提交 `due_at: null`）时同时清空派生的 `due_date` 和原提醒；若未显式提交 `reminder_mode` 则为 `none`。要转为无期限间隔提醒，同一请求需提交 `reminder_mode: "interval"` 与 `reminder_interval_minutes`；
  - 同一请求中 `due_date` 与 `due_at` 不得同时出现（即使值为 `null`），否则 400 `INVALID_REQUEST`。
- 提醒待发送条件（`GET /api/todos/reminders/due`，复用 `todoListResponse`）：返回 `done = false`、`reminder_at <= 当前时间` 的待办；其中 `due` 模式必须尚未发送/确认，`interval` 模式每次到达当前 `reminder_at` 即可再次发送。按 `reminder_at` 升序、相同则按 `id` 升序返回。
- 确认提醒（`POST /api/todos/{id}/reminder-ack`，无请求体）：`due` 仅在该行仍为 `due`、`reminder_at <= now` 且未确认时幂等写入 `reminder_sent_at`（迟到 ack 不会把 snooze/改期到未来的提醒提前标记已确认）；`interval` 仅在当前 `reminder_at <= now` 时把 `reminder_at` 推进为 `now + reminder_interval_minutes` 并记录内部 `reminder_sent_at`，立即重复 ack 不会重复推进。返回 `{ "id": <id>, "acknowledged": true }`；待办不存在返回 404 `NOT_FOUND`。
- 状态交互规则：
  - `due` ack 后不再出现；`interval` ack 后需等到新的 `reminder_at` 才再次出现。修改 `due_at` 为新值会重新计算 `reminder_at` 并重置确认标记，到期后可再次提醒；提交与现有值相同的 `due_at` 不重置；只有显式修改后的**有效提醒策略/提前量/间隔**与原值不同才重新排期并重置；仅修改 `text` / `done` 不重置；
  - `done = true` 的待办不提醒（即使已到期且未确认）；若之后恢复 `done = false`，且该提醒从未发送/确认过并已到期，会重新出现在待提醒列表中；
  - 应用退出期间不发送提醒（由 Electron 主进程轮询后端）；下次启动或下一次轮询时若仍未确认且已到期，仍会出现在待发送列表中，可补发一次。
- `DELETE` 成功后 data 固定为 `{ "id": <id>, "deleted": true }`。
- 全部待办文本只保存在本地 SQLite，不出现在简报 payload 或日志中；日志与错误消息不暴露 token、本机路径或内部提醒实现细节。

### 5.4 数据表与迁移

- 待办表结构由 Flyway 版本化迁移创建与升级：V1（`V1__init.sql`）建立 `todos(id, text, done, due_date, created_at, updated_at)`。
- V2（`V2__timed_todos.sql`）通过 `ALTER TABLE todos ADD COLUMN` 逐条新增 `due_at TEXT`、`reminder_at TEXT`、`reminder_sent_at TEXT`，并新增待提醒查询索引 `idx_todos_reminders_pending (done, reminder_sent_at, reminder_at)`；V1 保持不变，旧库可平滑升级。V3（`V3__todo_reminder_modes.sql`）追加 `reminder_mode`（非空默认 `none`）、`reminder_lead_minutes`、`reminder_interval_minutes`，将旧 timed 行回填为 `due`，并由 `due_at - reminder_at` 的实际分钟差推导提前量（钳制 0–1440）而非硬编码 15；已确认的旧行保留 `reminder_sent_at`，旧无时间行保持 `none`。新增 `idx_todos_reminders_v3_pending`；旧 V1/V2 文件不修改。
- `reminder_sent_at` 为后端内部字段（最近一次提醒确认/发送时间），不返回 JSON 响应；旧数据行的 `due_at`、`reminder_at`、`reminder_sent_at` 均为 `null`，不会产生提醒。
- `GET /api/todos/reminders/due` 对应查询：`done = 0 AND reminder_at IS NOT NULL AND reminder_at <= now AND ((reminder_mode='due' AND reminder_sent_at IS NULL) OR reminder_mode='interval')`。`reminder_sent_at` 仅作内部确认/发送时间，不输出 JSON。桌面端还会对 `interval` 在 Asia/Shanghai 22:00–08:00 静默，不 ack；这是 UI 层降噪规则，不改变数据库里的下一次提醒时间。

## 6. 契约测试覆盖

`npm test` 验证：

1. Schema 本身可被 Ajv 2020-12 严格模式加载。
2. `fixtures/` 中所有文件都在测试清单内，没有遗漏；全部 6 个错误码都有对应 fixture。
3. 每个 fixture 通过其对应响应 `$defs` 校验。
4. 主要业务不变量：手动 `slot = null`、旧快照保留 `generated_at`、失败尝试与 `is_stale` 对应、AQI 不可用不能为 `0`、数据源三态与 `items/error` 对应、新闻内容时间窗、失败时间晚于旧快照时间。
5. 关键非法输入被拒绝：错误时间偏移、未知字段、`schema_version` 错误、不可用 URL、大写/非法协议、错误 envelope、不可能的快照/尝试状态组合、非法任务状态组合、非法日期、空白待办等。
6. 限时待办扩展：`todo.timed.json`、`reminders.due.json`、`reminder.ack.json` 通过对应 Schema；`due_at` 非 `+08:00` 偏移被拒；创建/PATCH 同时提交 `due_date` 与 `due_at` 被拒；`reminderAckResponse` 校验（`acknowledged` 必须为 `true`、拒绝未知字段）。运行时提醒规则（提前量、待发送条件、ack 幂等、修改 `due_at` 重置、完成/恢复等）由 Java 实现测试覆盖。

以下运行时规则无法由静态 fixture 证明，已在 8.2 的 Java 实现测试中覆盖：

- 自动记录与手动版本按 5.1 规则选出 `latest`，包含“自动 → 手动 → 自动”的时序；
- 并发 `POST /generate` 只有一个返回 202，其余返回 409；入队即占锁；
- 缺失/错误令牌返回 401，携带任何 `Origin` 返回 403，`/api/health` 免令牌；
- 手动生成失败时保留旧快照、不新增版本、后续重试可恢复。

以下调度规则已在 8.4 的 Java 实现测试中覆盖：

- 启动与每小时补跑检查、当天两段都错过只补最近一段；
- 定时/补跑遇到锁占用时跳过，后续整点检查再补跑；
- 失败重试更新对应 `(date, slot)` 记录，不插入重复时段记录。

Java 端和 Electron 端的实现测试应复用同一批文件：

- Java 侧用 JSON Schema 校验序列化结果，确保控制器返回与 fixture 同形。
- Electron 侧用 fixture 驱动渲染与 mock，覆盖 ready / manual / evening（天气不可用）/ running / stale / empty / failed-no-snapshot 等展示状态。

fixture 均为虚构数据，新闻链接统一使用 `example.com`。
