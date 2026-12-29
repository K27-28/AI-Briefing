# 层间契约 v1（8.1 契约阶段）

状态：**已冻结**（2026-12-29）  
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

| HTTP 状态 | `error.code` | 场景 |
|---|---|---|
| 400 | `INVALID_REQUEST` | 请求 JSON 或字段校验失败 |
| 401 | `UNAUTHORIZED` | 本地令牌缺失或错误 |
| 403 | `FORBIDDEN` | 请求来源（`Origin`）不在白名单 |
| 404 | `NOT_FOUND` | 任务或待办不存在 |
| 409 | `GENERATION_IN_PROGRESS` | 已有生成任务运行，手动刷新不能同时启动 |
| 500 | `INTERNAL_ERROR` | 未预期的服务端错误；错误消息不暴露密钥或本机路径 |

错误样例：`fixtures/error.invalid-request.json`。

## 3. 时间规则

### 3.1 时区与格式

- 业务时区固定为 `Asia/Shanghai`，调度、补跑判断、简报日期、待办日期和任务日期均按该时区计算，不读取操作系统默认时区。
- 所有时间戳字段必须为 ISO-8601 并带 `+08:00` 偏移，例如 `2026-12-29T08:00:31+08:00`；允许 1–9 位小数秒，不接受 `Z` 或其他偏移。
- 所有 `date` / `due_date` 为 `YYYY-MM-DD`，按 `Asia/Shanghai` 的自然日解释。
- 当前契约中的时间戳字段：`generated_at`、`published_at`、`updated_at`（天气）、`aqi_updated_at`、`finished_at`、`created_at`、`updated_at`（任务与待办）。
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
- 定时或补跑触发时若生成锁被占用，本次跳过；后续整点检查仍会按上述规则发现缺失并补跑。
- 自动生成任务以 `(date, slot)` 为幂等键；同一时段失败后的重试更新该时段记录，不插入重复时段记录。
- 手动刷新不属于晨报/晚报，不占用 `(date, slot)`，不阻止后续自动任务按计划执行。

### 3.3 内容时间窗

- 晨报：`published_at` 落在生成时刻向前 12 小时内。
- 晚报：`published_at` 落在当日 08:00 至生成时刻之间。
- RSS 解析只使用 RSS/Atom 自带内容，不额外抓取网页正文；无法获得合法时间戳的条目不得进入摘要管线。

### 3.4 状态与旧快照判断

- `briefing` 快照存储状态允许 `generating / ready / failed`；`GET /api/briefing/latest` 只返回成功快照，所以响应中 `briefing.status` 固定为 `ready`。
- `last_attempt` 是最近一次生成任务（无论自动或手动）的摘要，状态取 `queued / running / succeeded / failed`：
  - `queued` / `running`：`finished_at = null`，`error = null`；
  - `succeeded`：`finished_at` 为时间戳，`error = null`；
  - `failed`：`finished_at` 为时间戳，`error` 为非空失败摘要。
- `is_stale = true` 当且仅当当前返回了成功快照、且最近一次尝试为 `failed`（即快照的 `generated_at` 早于该次失败尝试的 `finished_at`）。没有成功快照时 `is_stale = false`，由 `last_attempt` 表达失败。
- 失败回退时必须保留旧快照原有 `generated_at` 和全部内容；界面提示“本次更新失败，当前显示的是上一份简报”。

## 4. 接口清单

| 方法 | 路径 | 成功状态 | 响应 `$defs` | fixture |
|---|---|---|---|---|
| GET | `/api/health` | 200 | `healthResponse` | `health.ready.json` |
| GET | `/api/briefing/latest` | 200 | `briefingLatestResponse` | `briefing-latest.ready.json`、`.manual.json`、`.stale.json`、`.empty.json` |
| POST | `/api/briefing/generate` | 202 | `briefingGenerateAcceptedResponse` | `briefing-generate.accepted.json` |
| GET | `/api/briefing/jobs/{id}` | 200 | `briefingJobResponse` | `briefing-job.running.json`、`.succeeded.json`、`.failed.json` |
| GET | `/api/todos` | 200 | `todoListResponse` | `todos.list.json` |
| POST | `/api/todos` | 201 | `todoResponse` | `todo.created.json` |
| PATCH | `/api/todos/{id}` | 200 | `todoResponse` | `todo.updated.json` |
| DELETE | `/api/todos/{id}` | 200 | `todoDeleteResponse` | `todo.deleted.json` |

- `GET /api/briefing/latest` 永远返回 200；从未有成功快照时返回 `briefing: null`、`is_stale: false`、`last_attempt: null`（见 `briefing-latest.empty.json`）。不是用 404 表示“暂无数据”。
- `POST /api/briefing/generate` 无业务请求体：可省略 body 或发送 `{}`；若发送 JSON，必须满足 `emptyRequest`。已有任务运行时返回 409 `GENERATION_IN_PROGRESS`，不排队、不重复生成。
- `GET /api/briefing/jobs/{id}` 不存在时返回 404 `NOT_FOUND`。
- 待办接口均返回 200/201 的 JSON 包络；`DELETE` 不返回 204，以便统一包络。

### 请求体契约

`POST /api/todos` 使用 `todoCreateRequest`：

```json
{ "text": "写周报", "due_date": "2026-12-29" }
```

- `text` 必填且非空白。
- `due_date` 可省略或为 `null`。
- 不接受 `done`；新待办固定 `done = false`。

`PATCH /api/todos/{id}` 使用 `todoPatchRequest`：

```json
{ "done": true }
```

- 只更新请求中出现的字段，至少提供一个字段（`text` / `done` / `due_date`）。
- `due_date: null` 表示清除截止日期；其他字段不可设为 `null`。
- 更新成功后返回完整待办对象。

## 5. 关键响应语义

### 5.1 `briefing` 快照

- `slot`：自动晨报为 `morning`，自动晚报为 `evening`；手动生成为 `null`。不允许字符串 `"manual"`。
- `weather`：天气源不可用时为 `null`；可用时包含 `city`、`temp`、`high`、`low`、`precip`、`updated_at`、`aqi`、`aqi_status`、`aqi_updated_at`。
  - 温度单位为摄氏度（°C），`precip` 为 0–100 的百分比；默认城市成都，具体经纬度和统计时间范围由配置冻结。
  - `aqi_status = "ok"` 时，`aqi` 必须为非负整数、`aqi_updated_at` 必须为时间戳。
  - `aqi_status = "unavailable"` 时，`aqi` 必须为 `null`，不得显示为 `0`；`aqi_updated_at` 可保留上一次成功时间或为 `null`。
- `news` 中每条的 `title`、`summary`、`source`、`url`、`published_at` 均必填；`url` 只允许 `http://` 或 `https://`，最终值由 Java 从原始 RSS 条目回填，不使用模型生成的链接。
- `sources` 中每项：
  - `ok`：必须带 `items >= 1`，不得带 `error`；
  - `empty`：必须带 `items = 0`，不得带 `error`，表示来源正常但没有符合条件的内容；
  - `error`：必须带非空 `error`，如提供 `items` 只能为 `0`，表示来源暂时不可用。
- `briefing.status` 只描述该快照，固定为 `ready`；最近一次尝试成功或失败看 `last_attempt`，不要看 `briefing.status`。
- 快照中不包含待办；待办由独立 `/api/todos` 接口提供，待办提醒由本地模板按未完成数量拼接，不调用大模型。

### 5.2 生成任务

- `trigger`：`schedule`（定时）、`catchup`（启动/整点补跑）、`manual`（手动）。
- `manual` 任务的 `slot` 必须为 `null`；`schedule` / `catchup` 任务的 `slot` 必须为 `morning` 或 `evening`。
- `status` 为 `queued / running / succeeded / failed`，其 `finished_at` 与 `error` 配合规则同上。
- 任务日期（`date`）按创建时刻的 `Asia/Shanghai` 自然日填写；手动任务也使用当前业务日期。

### 5.3 待办

- `done` 为布尔值；`due_date` 为日期或 `null`。
- `created_at` 首次创建时间；`updated_at` 每次实际更新后刷新。
- `DELETE` 成功后 data 固定为 `{ "id": <id>, "deleted": true }`。
- 全部待办文本只保存在本地 SQLite，不出现在简报 payload 或日志中。

## 6. 契约测试覆盖

`npm test` 验证：

1. Schema 本身可被 Ajv 2020-12 严格模式加载。
2. `fixtures/` 中所有文件都在测试清单内，没有遗漏。
3. 每个 fixture 通过其对应响应 `$defs` 校验。
4. 主要业务不变量：手动 `slot = null`、旧快照保留 `generated_at`、失败尝试与 `is_stale` 对应、AQI 不可用不能为 `0`、数据源三态与 `items/error` 对应。
5. 关键非法输入被拒绝：错误时间偏移、未知字段、`schema_version` 错误、非法 URL、错误 envelope、非法任务状态组合、空白待办等。

Java 端和 Electron 端的实现测试应复用同一批文件：

- Java 侧用 JSON Schema 校验序列化结果，确保控制器返回与 fixture 同形。
- Electron 侧用 fixture 驱动渲染与 mock，覆盖 ready / manual / stale / empty 四种展示。

fixture 均为虚构数据，新闻链接统一使用 `example.com`。
