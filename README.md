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

默认 `briefing.offline=true` 使用离线 fixture。推荐直接在桌面端“设置 → 运行模式”打开“在线模式”并保存（保存后自动重启本地服务生效，无需重启整个应用）；也可用环境变量启动（显式非空 `BRIEFING_OFFLINE` 优先于设置页开关）：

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

- **LLM 配置**：普通用户可在桌面端“设置”页配置并加密保存 API Key、Base URL、模型名、超时与启用开关；也可继续用环境变量 `BRIEFING_LLM_API_KEY`（或 `DEEPSEEK_API_KEY`）、`BRIEFING_LLM_BASE_URL`、`BRIEFING_LLM_MODEL`、`BRIEFING_LLM_TIMEOUT_MS`（默认 20000）、`BRIEFING_LLM_TEMPERATURE`（默认 0.2，范围 0.0–2.0）、`BRIEFING_LLM_PROMPT_PATH`（默认 `prompts/morning.txt`）、`BRIEFING_LLM_ENABLED`。**环境变量显式覆盖 > 设置页保存值 > 内置默认**。LLM 接口必须使用 HTTPS，只有 `localhost`/`127.0.0.0/8`/`::1` 等回环地址允许用于本地 mock 或本地网关。
- **密钥安全**：设置页保存的 API Key 使用 Electron `safeStorage`（Windows DPAPI）加密落盘到独立密文文件 `secrets/llm-key.dat`，仅主进程按需解密到内存并通过子进程环境变量传给 Java；不写入 `preferences.json`/`settings.json`/SQLite/请求体/日志，也不回传渲染进程。环境变量 Key 仅继承给后端进程，不复制进加密存储。
- **采集配置**：`BRIEFING_COLLECTOR_TIMEOUT_MS`（单源总超时，默认 8000）、`BRIEFING_COLLECTOR_MAX_BODY_BYTES`（默认 4 MB）、`BRIEFING_COLLECTOR_MAX_REDIRECTS`（默认 5）、`BRIEFING_WEATHER_FORECAST_URL` / `BRIEFING_WEATHER_AIR_QUALITY_URL`；新闻源默认面向泛中文读者，使用官方 RSS/Atom（仅消费 feed 标题/链接/摘要，不抓取正文）：中国新闻网·要闻/财经/国际/社会（`BRIEFING_RSS_CHINANEWS_HEADLINES_URL` / `..._FINANCE_URL` / `..._WORLD_URL` / `..._SOCIETY_URL`）、36氪·快讯（`BRIEFING_RSS_36KR_NEWSFLASH_URL`）、少数派（`BRIEFING_RSS_SSPAI_URL`）；备选源 IT之家、界面新闻默认关闭，可分别用 `BRIEFING_RSS_ITHOME_ENABLED=true` / `BRIEFING_RSS_JIEMIAN_ENABLED=true` 启用（URL 可用 `BRIEFING_RSS_ITHOME_URL` / `BRIEFING_RSS_JIEMIAN_URL` 覆盖）；完整列表见 `server/src/main/resources/application.yml`。
- **定时与补跑**：`Asia/Shanghai` 每天 08:00 晨报、18:00 晚报；应用启动时及每小时整点检查补跑（两段都错过只补最近一段）；`BRIEFING_SCHEDULER_ENABLED=false` 可关闭调度。自动任务与手动刷新共用生成锁，重复触发不会重复生成。
- **运行日志**：每次生成（成功/失败、手动/自动）向 `%APPDATA%\briefing-card\logs\run-YYYY-MM-DD.jsonl` 追加一行，记录来源状态计数、去重前后条数、token 用量、耗时与安全错误摘要，不含新闻正文、待办文本、URL 或密钥；可用 `BRIEFING_LOGS_DIR` 覆盖目录。
- **晚报待办提醒**：桌面端在晚报时根据本地待办显示“今日还有 N 项未完成”，由本地模板拼接，不调用模型。

未接入 LLM 或 `BRIEFING_LLM_ENABLED=false` 时，在线模式沿用本地摘要策略（RSS 描述截断）。

### 本地内容偏好与点击记录

首次启动会弹出话题选择；之后可通过卡片右上角“设置”按钮或托盘菜单“设置…”打开设置面板修改内容偏好、AI 摘要配置与本地数据。偏好和新闻点击记录只写入数据目录下的
`preferences.json` / `interactions.jsonl`，不搭建推荐服务器，也不上传点击数据。在线采集生成简报时，
本地 Java 后端按已选话题和近期点击频率对候选新闻排序；LLM 模式只会看到排序后的候选列表，
偏好/点击字段不会作为结构化数据发送给模型，但列表顺序本身会体现个性化。离线 fixture 是固定演示数据，不受该排序影响。
点击记录不保存结构化 URL 字段，但摘要原文中的链接文本可能随摘要保留；点击日志超过 1MB 时会轮转，只保留最近 1000 条。
偏好文件缺失但点击记录仍存在时，点击权重仍会参与排序。设置页可查看/清空点击记录（需确认、不可恢复）、恢复默认话题，
并可关闭点击个性化（`preferences.json` 的 `click_personalization: false`，Java 端忽略点击统计但保留话题加权；缺省为 `true`）。

### 桌面端设置页

- **入口**：卡片右上角 `#settings-button`（`aria-label="设置"`）与托盘菜单“设置…”；首次引导未完成时仍强制先完成话题选择。设置面板为单列滚动 + 吸底操作栏（`role="dialog"`、`aria-modal`、焦点陷阱、`#app` inert）；打开期间暂停窗口失焦自动隐藏，显式隐藏/关闭/退出时丢弃草稿与未保存 Key 并取消在途测试。
- **精简呈现**：主卡片与设置页去除冗余装饰（报头仅保留品牌标题与操作按钮、`今日要点`不带英文翻译、空状态/设置分区去除装饰性英文）；设置项说明压缩为直接提示，仅环境变量覆盖时显示来源提示；运行模式保存后如模式变化自动重启本地服务，端口/数据目录/代理仍需环境变量并重启整个应用。
- **内容偏好**：话题多选（至少一项，白名单与首次引导一致）、恢复默认话题（确认）、点击个性化开关、点击记录条数、清空点击历史（确认 + 不可恢复提示）、本地数据目录与隐私说明；仅内容偏好变更不重启后端，提示下次生成生效。
- **运行模式（离线/在线）**：设置页“在线模式”开关（默认关闭=离线 fixture，保存为 `settings.json` 的 `offline`）；保存时如有效模式变化（在线↔离线，含切回离线）自动重启本地 Java 服务并注入 `BRIEFING_OFFLINE=true/false`，不关闭当前窗口、不重启整个应用。环境变量 `BRIEFING_OFFLINE` 非空时覆盖开关（仅 `false` 表示在线，其它非空值均离线）并显示提示。实际生效模式以后端最近一次就绪为准；重启失败/后端停止或生成竞态未切换时设置页明确提示“本地服务未运行/已保存但尚未生效”，此后任何保存（含切回原模式、仅改偏好、相同配置）都会重试强制重启，成功就绪后清除待重启提示。外部后端模式不重启、不跟踪桌面端生效/待重启，设置页不声称桌面端推算的模式生效（仅保存本机偏好并提示自行重启外部服务），同时隐藏环境变量覆盖生效值与离线提示、保留外部后端提示。
- **AI 自动摘要**：启用开关、Base URL（仅 HTTPS，回环 HTTP 例外，自动追加 `/chat/completions`）、模型名、API Key（密码框、永不回显已保存 Key、可替换/清除、仅在输入新值时显隐）、测试连接（使用当前草稿发送仅含 `ping` 的最小请求，不跟随重定向、不泄露 Key/响应体）、高级超时（1000–120000ms）。默认/设置页值不再重复显示来源行，仅环境变量覆盖时显示来源与当前生效值，非法环境变量显示精简警告。
- **保存与应用**：非敏感配置与运行模式写入 `<DATA_DIR>/settings.json`；API Key 经 `safeStorage` 加密写入 `<DATA_DIR>/secrets/llm-key.dat`（不可用/损坏时不回退明文，提示改用环境变量或重输）。在线模式 + 托管后端保存 AI 配置或切换运行模式后自动重启本地 Java 服务并注入合并后的 `BRIEFING_LLM_*` / `BRIEFING_OFFLINE` 环境变量；生成任务进行中仅在保存会重启本地服务时跳过 AI/模式保存（内容偏好仍可保存）并提示稍后再试，离线仅保存 AI 配置不被阻止；离线模式保存 AI 配置返回 `deferred-offline` 并提示开启在线模式后生效（设置页离线提示按环境变量覆盖/外部后端/待重启状态动态显示），外部后端模式提示自行重启外部服务；重启失败/后端停止时保留已保存设置并明确提示，标记后端未运行且失效已生效指纹，面板不锁定保存按钮，可直接再次保存重试重启（运行模式与 AI 配置均区分实际已生效与已保存目标；之后任何保存含相同配置/仅改偏好都会重试重启，成功就绪后清除待重启）。外部后端模式下设置页不显示桌面端推算的“当前生效”模式/离线提示，保存仍按离线优先或外部未生效提示自行重启外部服务。
- **环境变量优先级**：所有可覆盖项均遵循“环境变量显式覆盖 > 设置页保存值 > 内置默认”，包括 `BRIEFING_OFFLINE` 与 `BRIEFING_LLM_*`（Key 回退 `DEEPSEEK_API_KEY`）；早于设置页的旧环境变量配置保持兼容。详细交互、安全边界与测试说明见 [desktop/README.md](desktop/README.md)。

### 节假日主题

桌面卡片按北京时间自动切换元旦、春节、圣诞节主题：在节日当天及前后 3 天（共 7 天）内显示节日徽标、对应色板与半透明磨砂卡片，并叠加纯 CSS/SVG 装饰（不引用外部图片或网络资源）；跨零点后自动更新，窗口重新显示时同步刷新，主进程窗口底色随主题变化。`prefers-reduced-motion` 下关闭装饰动画。纯逻辑位于 `desktop/renderer/holiday.js`，测试见 `desktop/test/holiday.test.mjs`。

### 待办手帐与提醒

待办区采用方案 A“暖笺手帐”：仅调整待办区域，不改动上方简报标题、天气、新闻和数据源的既有排版。截止时间与提醒时间分开显示，业务时区固定 `Asia/Shanghai`。

- **自然语言时间推断（本地规则，不调用模型、不联网）**：输入“明天下午三点前提交周报”会在输入框下方提示“截止 明天 15:00 · 提前 15 分钟提醒”，并显示“推测 / 修改 / 移除”；保存后进入 `due` 截止前提醒。只有日期（如“明天交报销单”）时只保存模糊 `due_date`，不伪造精确 `due_at`，并默认每 4 小时提醒；没有明确时间时同样默认每 4 小时温和提醒。裸“N 点”必须带日期或上午/下午/晚上等时段语境，并排除“第 10 点 / 十点建议 / 9 点注意事项 / 12 点总结”等非时刻用法；“每周五”以及“每天/每日/每晚/每月/每年/每个工作日/每隔…”等重复规则不推断成单次截止（降级为每 4 小时间隔提醒）。带时段的冒号时间与“N 点”同样换算：“明天晚上8:30”为次日 20:30、“明晚12:30”为后天 00:30、“下午3:30”为当天 15:30。相对时长支持“半小时后 / 半小时之后 / 一个半小时后 / 两个半小时后 / 1.5小时后 / 一小时三十分钟后 / 1小时30分后”；相对时长以及“提醒我/叫我/通知我”等意图按目标时刻到点提醒（`reminder_lead_minutes=0`），不提前消耗时长；其余明确截止时间默认最多提前 15 分钟。“下周星期五 / 下个星期五”均指下一周。过去表达（昨天/前天/上周五/去年等）不会推断为未来；“晚上/夜里 1–5 点”解释为次日凌晨，12 点也落到次日 00:00。所有精确推断结果都保证 `due_at > now`。
- **手动截止、短时截止与提醒安排**：点“手动设置截止时间”可使用 `datetime-local` 选择北京时间，手动值优先于自动推断，保存为 `due` 模式。桌面创建/推断的 `due` 任务会显式提交提前量，默认最多提前 15 分钟；距截止不足 15 分钟时按剩余整分钟缩小提前量（不足 1 分钟则到点提醒），避免提醒时间落在过去；自然语言推断的相对时长与“提醒我/叫我/通知我”意图直接到点提醒（提前量 0）。`BRIEFING_TODO_REMINDER_LEAD_MINUTES` 只作为 API 未显式传 `reminder_lead_minutes` 时的后端默认值。未完成且有提醒的任务中，`interval` 随时可点“10 分钟后提醒我”，`due` 只在提醒时刻已到后显示该按钮；它把下一次提醒重新安排为 `now + 10 分钟`（不保证晚于原计划），并不修改截止时间。完成后不再提醒。
- **提醒策略**：`reminder_mode` 有 `none` / `due` / `interval`；`reminder_at` 表示下一次提醒时刻。`due` 为一次性提前提醒，`interval` 每次提醒后按间隔推进下一次（例如 240 分钟），`reminder_lead_minutes` / `reminder_interval_minutes` 分别保存提前量与间隔；无期限任务的间歇提醒在 22:00–08:00 静默，不确认也不丢，08:00 后仍符合下一次轮询时补发。PATCH 中这两个字段可显式传 `null` 清除旧模式的覆盖值；只有实际生效的模式/提前量/间隔或截止时间改变时才重排期、重置确认状态，重发相同策略值不会让已确认的 `due` 提醒再次触发。
- **桌面端提醒**：Electron 主进程在后端就绪期间每 20 秒轮询 `GET /api/todos/reminders/due`（可用 `BRIEFING_REMINDER_POLL_MS` 覆盖间隔），通知成功展示后才 ack；`due` ack 后不再重复，`interval` ack 后推进到下一次。主进程在 ack 成功后向渲染进程发送仅含待办 id 的 `todos:reminderAcknowledged` 事件，界面防抖重新拉取待办，因此提醒弹出后“下次提醒”立即更新，不会在窗口常开时长期显示旧时间。提醒依赖应用常驻托盘；完全退出期间不发送，重新打开后符合条件且未确认的提醒会补发。
- **开发/测试**：设置 `BRIEFING_DISABLE_REMINDERS=1` 可禁用桌面端提醒轮询（冒烟测试默认禁用）。
- 详细接口契约见 [contract/README.md](contract/README.md) 第 5.3 节，桌面端配置与界面说明见 [desktop/README.md](desktop/README.md)。

### 语音键入（仅 Windows，可选）

待办输入框旁的麦克风按钮支持把语音识别成文字并填入输入框；填入后与其他输入一样触发本地时间推断，用户确认后才保存（不自动创建待办）。再次点击麦克风结束录音并识别，独立取消按钮或 Esc 丢弃录音。

- 使用随应用分发的本地神经网络识别引擎 **sherpa-onnx**（`zipformer-ctc-small-zh-int8` 中文模型）在本机离线完成，替代原先准确率较低的 Windows 旧版 SAPI 听写引擎；由 Electron 主进程调用 System32 绝对路径的 `powershell.exe` 录音（waveIn）并运行随包引擎。不联网、不记录识别文本/音频或本机路径（仅失败时输出不含内容的固定 `[voice]` 诊断日志）、不经过 Java 后端或 LLM。
- 录音只写入主进程创建的一次性临时 WAV，识别结束/取消/超时/异常后立即删除（取消/超时会用 `taskkill /T /F` 结束整个进程树，清理失败按 2s/4s/8s 退避重试；启动时立即清理所属进程已退出的 PID 前缀遗留，其它同前缀条目超过 24h 清理）；不长期保存音频。脚本完成设备打开与 300ms 噪声校准后才输出就绪标记并提示“正在聆听”，主进程硬超时 20s（最长录 8s，检测到句尾静音提前结束并裁剪首尾静音），输入框满 500 字时明确提示未追加。
- 录音中再次点击麦克风现在表示“**结束录音并识别当前内容**”：主进程在会话临时目录中写入结束哨兵，PowerShell 录音循环看到哨兵后停止采集，但保留已录下的语音并继续走修剪、WAV 写入和 sherpa-onnx 识别。要放弃本次录音，使用“取消本次语音”按钮、`Esc`、打开设置/偏好弹窗或隐藏/退出应用；这些取消路径才会终止子进程树并丢弃录音。语音准备阶段尚未开始录音时再次点击只提示稍候，不会提交空内容，仍可用取消按钮放弃。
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

- 安装包：`desktop/dist/AI-Briefing-Setup-0.2.0.exe`（NSIS，非一键安装、可选目录；安装/升级时始终创建桌面快捷方式与开始菜单快捷方式，`createDesktopShortcut: "always"` 即使旧快捷方式被删除也会重建）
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
