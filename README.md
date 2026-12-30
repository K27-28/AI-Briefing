# AI-Briefing

一款面向 Windows 桌面的 AI 智能简报卡片工具：Electron + Java，每天早晚自动生成新闻摘要、本地天气与待办卡片。

## 当前进度

- [x] 8.1 契约阶段：共享 JSON Schema、fixture、错误格式与时间规则，见 [contract/README.md](contract/README.md)
- [x] 8.2 离线闭环：离线 fixture → Java API（SQLite/Flyway、令牌与 Origin 校验、待办持久化、手动刷新）→ Electron 卡片
- [x] 8.3 数据采集：Open-Meteo 天气/AQI 与多源 RSS/Atom 并发采集、单源失败隔离、URL/标题去重与清洗管线（离线模式仍为默认）
- [x] 8.4 生成与调度：LLM 结构化摘要（重试/校验/索引回填）、08:00/18:00 晨晚报、启动与整点补跑、幂等与生成锁、JSONL 运行日志、晚报本地待办提醒
- [x] 8.5 演示打包：Windows x64 NSIS 安装包与免安装目录，内置精简 JRE、后端 jar、fixtures 与提示词；打包后 exe 冒烟验证通过

## 目录

| 路径 | 说明 |
|---|---|
| `contract/` | 冻结的 HTTP JSON 契约、共享 fixture 与 Node 契约测试 |
| `server/` | Spring Boot 3 + SQLite/Flyway 本地后端 |
| `desktop/` | Electron 桌面卡片（主进程 / preload / renderer） |
| `prompts/morning.txt` | LLM 简报提炼提示词（把 RSS 内容视为不可信数据） |
| `data/fixtures/` | 离线演示 fixture（见 [data/fixtures/README.md](data/fixtures/README.md)） |
| `logs/` | 仓库日志目录占位；运行 JSONL 日志默认位于数据目录的 `logs/run-*.jsonl` |

## 快速体验（默认离线模式）

环境要求：Java 17 及以上、Maven 3.9 及以上、Node.js 22.12 及以上。

```powershell
# 1. 构建并测试后端（从仓库根目录执行）
mvn -f server/pom.xml test
mvn -f server/pom.xml package -DskipTests

# 2. 启动桌面端
cd desktop
npm install
npm start
```

桌面端会自动启动 `server/target/briefing-server-0.1.0.jar`，生成随机本地令牌并传入子进程，
使用离线 fixture 初始化数据库，数据库默认位于 `%APPDATA%\briefing-card\data.db`。
首次安装若 Electron 二进制下载失败，见 [desktop/README.md](desktop/README.md) 中的镜像处理。
托盘右键菜单可切换“开机自启动”（写入当前 Windows 用户登录项）。

### 在线采集与 AI 摘要模式（8.4）

默认 `briefing.offline=true` 使用离线 fixture。启用真实天气、RSS 采集与 LLM 摘要：

```powershell
$env:BRIEFING_OFFLINE = "false"
$env:BRIEFING_DATA_DIR = "$env:TEMP\briefing-online"   # 可选：使用干净数据库，避免先读到 offline 种子快照
$env:BRIEFING_LLM_API_KEY = "你的 API Key"              # 也可使用 DEEPSEEK_API_KEY
# $env:BRIEFING_LLM_BASE_URL = "https://api.deepseek.com"
# $env:BRIEFING_LLM_MODEL = "deepseek-chat"
cd desktop
npm start
```

在线模式下，手动“立即刷新”、`POST /api/briefing/generate` 或定时任务会并发请求 Open-Meteo 预报/空气质量接口与配置的 RSS/Atom 源，清洗后把候选新闻发送给 OpenAI 兼容的 LLM 接口提炼（一次重试）。模型只返回索引、摘要与总标题，标题/来源/URL/时间由程序按索引回填；天气与待办不送入模型。单个 RSS 源失败或天气失败不会阻断其他来源；全部来源都不可用或 LLM 连续失败时本次生成失败并保留旧快照。

- **LLM 配置**：`BRIEFING_LLM_API_KEY`（或 `DEEPSEEK_API_KEY`，仅从环境变量读取）、`BRIEFING_LLM_BASE_URL`、`BRIEFING_LLM_MODEL`、`BRIEFING_LLM_TIMEOUT_MS`（默认 20000）、`BRIEFING_LLM_TEMPERATURE`（默认 0.2，范围 0.0–2.0）、`BRIEFING_LLM_PROMPT_PATH`（默认 `prompts/morning.txt`）、`BRIEFING_LLM_ENABLED`。LLM 接口必须使用 HTTPS，只有 `localhost`/`127.0.0.0/8`/`::1` 等回环地址允许用于本地 mock 或本地网关。
- **密钥安全**：API key 只从环境变量读取，不写入配置、数据库、请求体或日志。
- **采集配置**：`BRIEFING_COLLECTOR_TIMEOUT_MS`（单源总超时，默认 8000）、`BRIEFING_COLLECTOR_MAX_BODY_BYTES`（默认 4 MB）、`BRIEFING_COLLECTOR_MAX_REDIRECTS`（默认 5）、`BRIEFING_WEATHER_FORECAST_URL` / `BRIEFING_WEATHER_AIR_QUALITY_URL`、`BRIEFING_RSS_HN_URL` / `BRIEFING_RSS_SSPAI_URL` / `BRIEFING_RSS_TECHCRUNCH_URL`；完整列表见 `server/src/main/resources/application.yml`。
- **定时与补跑**：`Asia/Shanghai` 每天 08:00 晨报、18:00 晚报；应用启动时及每小时整点检查补跑（两段都错过只补最近一段）；`BRIEFING_SCHEDULER_ENABLED=false` 可关闭调度。自动任务与手动刷新共用生成锁，重复触发不会重复生成。
- **运行日志**：每次生成（成功/失败、手动/自动）向 `%APPDATA%\briefing-card\logs\run-YYYY-MM-DD.jsonl` 追加一行，记录来源状态计数、去重前后条数、token 用量、耗时与安全错误摘要，不含新闻正文、待办文本、URL 或密钥；可用 `BRIEFING_LOGS_DIR` 覆盖目录。
- **晚报待办提醒**：桌面端在晚报时根据本地待办显示“今日还有 N 项未完成”，由本地模板拼接，不调用模型。

未接入 LLM 或 `BRIEFING_LLM_ENABLED=false` 时，在线模式沿用本地摘要策略（RSS 描述截断）。

### 本地内容偏好与点击记录

首次启动会弹出话题选择，之后可用卡片右上角的滑杆图标修改。偏好和新闻点击记录只写入数据目录下的
`preferences.json` / `interactions.jsonl`，不搭建推荐服务器，也不上传点击数据。在线采集生成简报时，
本地 Java 后端按已选话题和近期点击频率对候选新闻排序；LLM 模式只会看到排序后的候选列表，
偏好/点击字段不会作为结构化数据发送给模型，但列表顺序本身会体现个性化。离线 fixture 是固定演示数据，不受该排序影响。
点击记录不保存结构化 URL 字段，但摘要原文中的链接文本可能随摘要保留；点击日志超过 1MB 时会轮转，只保留最近 1000 条。
偏好文件缺失但点击记录仍存在时，点击权重仍会参与排序。

### 限时待办与到期提醒

待办支持可选的截止日期时间（`due_at`，业务时区固定 `Asia/Shanghai`，接口时间戳必须带 `+08:00` 偏移），后端据此计算提醒时间 `reminder_at = due_at - 提前分钟数`；旧字段 `due_date` 保持兼容。

- **提前量配置**：`BRIEFING_TODO_REMINDER_LEAD_MINUTES`（默认 `15` 分钟，可设 `0–1440`，越界值截断到边界）。
- **桌面端提醒**：Electron 主进程在后端就绪期间每 20 秒轮询 `GET /api/todos/reminders/due`（可用 `BRIEFING_REMINDER_POLL_MS` 覆盖间隔），对未完成且已到提醒时间的待办弹出系统通知，并在通知展示后调用 `POST /api/todos/{id}/reminder-ack` 避免重复提醒；通知未能展示时不确认，下次轮询重试。
- **提醒语义**：修改 `due_at` 会重新计算提醒并重置已确认状态；仅修改文本或完成状态不会重置；标记完成或确认后不再提醒。提醒依赖桌面应用常驻运行（窗口可隐藏到托盘），应用退出期间不发送提醒，下次启动后的首次轮询会补发尚未确认的到期提醒。
- **开发/测试**：设置 `BRIEFING_DISABLE_REMINDERS=1` 可禁用桌面端提醒轮询（冒烟测试默认禁用）。
- 详细接口契约见 [contract/README.md](contract/README.md) 第 5.3 节，桌面端配置与界面说明见 [desktop/README.md](desktop/README.md)。

### 语音键入（仅 Windows，可选）

待办输入框旁的麦克风按钮支持把语音识别成文字并填入输入框，用户确认后才保存（不自动创建待办，也不解析截止时间）。

- 使用随应用分发的本地神经网络识别引擎 **sherpa-onnx**（`zipformer-ctc-small-zh-int8` 中文模型）在本机离线完成，替代原先准确率较低的 Windows 旧版 SAPI 听写引擎；由 Electron 主进程调用 System32 绝对路径的 `powershell.exe` 录音（waveIn）并运行随包引擎。不联网、不记录识别文本/音频或本机路径（仅失败时输出不含内容的固定 `[voice]` 诊断日志）、不经过 Java 后端或 LLM。
- 录音只写入主进程创建的一次性临时 WAV，识别结束/取消/超时/异常后立即删除（取消/超时会用 `taskkill /T /F` 结束整个进程树，清理失败按 2s/4s/8s 退避重试；启动时立即清理所属进程已退出的 PID 前缀遗留，其它同前缀条目超过 24h 清理）；不长期保存音频。脚本完成设备打开与 300ms 噪声校准后才输出就绪标记并提示“正在聆听”，主进程硬超时 20s（最长录 8s，检测到句尾静音提前结束并裁剪首尾静音），输入框满 500 字时明确提示未追加。
- 需要可用麦克风；模型缺失/无麦克风/无语音/超时/失败均返回中文提示，不影响手动输入。应用窗口隐藏、退出或打开偏好弹窗时会取消进行中的识别。
- 开发/冒烟可用 `BRIEFING_DISABLE_VOICE=1` 禁用；`BRIEFING_VOICE_SCRIPT` 与 `BRIEFING_VOICE_ENGINE_DIR` 仅在未打包的开发/冒烟环境可覆盖识别脚本与引擎目录（默认 `desktop/lib/voice/recognize.ps1` 与 `desktop/build/voice`，打包期固定为 `resources/voice`），打包产物（含 packaged smoke）忽略这两个变量。开发期真实语音输入需先执行 `npm.cmd run prepare:voice` 下载并校验固定版本的引擎与模型（约 78.8 MiB，位于已忽略的 `desktop/build/voice`）；单元测试与 mock 冒烟不需要这些资源。

### 单独启动后端（可选）

```powershell
$env:BRIEFING_LOCAL_TOKEN = (node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")
$env:BRIEFING_DATA_DIR = "$env:TEMP\briefing-dev"
$env:BRIEFING_FIXTURES_DIR = (Resolve-Path "data\fixtures").Path
$env:BRIEFING_PORT = "18080"
# $env:BRIEFING_OFFLINE = "false"   # 需要在线采集时取消注释
java -jar server\target\briefing-server-0.1.0.jar
```

除 `GET /api/health` 外，所有 `/api/*` 请求需要请求头 `X-Briefing-Token`；任何携带 `Origin` 的请求都会返回 403。

## Windows 打包（8.5）

前提：Windows x64、JDK（含 `jlink`）、Maven、Node.js 22.12+。

```powershell
cd desktop
npm.cmd install
npm.cmd run package:win
npm.cmd run test:smoke:packaged
```

- 安装包：`desktop/dist/AI-Briefing-Setup-0.2.0.exe`（NSIS，非一键安装、可选目录、桌面/开始菜单快捷方式）
- 免安装目录：`desktop/dist/win-unpacked/AI-Briefing.exe`
- 打包产物内置精简 JRE（约 63 MB）、后端 jar、离线 fixtures、`prompts/morning.txt` 以及本地离线语音识别引擎/中文模型（`resources/voice`，约 78.8 MiB；打包脚本自动下载并按 SHA-256 校验固定版本），目标机器无需预装 Java 或系统语音识别组件
- 运行期资源位于 `resources/server`、`resources/jre`、`resources/data/fixtures`、`resources/prompts`、`resources/voice`、`resources/third-party`；数据库仍写入 `%APPDATA%\briefing-card\data.db`
- 打包产物、`desktop/build/jre` 与 `desktop/build/voice` 不提交 git；下载 Electron/NSIS 失败时的镜像配置、静默安装与清理步骤见 [desktop/README.md](desktop/README.md)
- 安装包未做代码签名，Windows 可能提示未知发布者

## 测试

```powershell
# 契约测试
cd contract
npm install
npm test

# 后端测试
mvn -f server/pom.xml test

# 桌面端单元测试
cd desktop
npm install
npm test

# Electron 冒烟（模拟后端，不需要 Java 后端）
npm run test:smoke:mock

# Electron + 真实 Java 后端冒烟（需先构建 server jar）
npm run test:smoke
```

Windows PowerShell 若拦截 `npm.ps1`，请使用 `npm.cmd`。
