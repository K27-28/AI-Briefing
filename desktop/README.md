# AI 简报桌面端（Electron）

AI-Briefing 的 Windows 桌面卡片：无边框、置顶、跳过任务栏，默认停靠在主屏工作区右下角；
失焦自动隐藏到托盘。渲染进程不直接联网、不接触令牌，所有后端调用经 preload → IPC → 主进程
原生 `http` 客户端转发给本地 Java 服务。

## 快速开始

```powershell
cd desktop
npm.cmd install        # 首次会安装 Electron 45.8.2 与 electron-builder 26.18.0
npm.cmd run prepare:voice  # 仅开发期真实语音键入需要：下载并校验本地识别引擎与中文模型到 build/voice（约 78.8 MiB）
npm.cmd start          # 启动桌面端（会自动启动 Java 后端）
```

首次需要 `server/target/briefing-server-0.1.0.jar` 已构建（或通过 `BRIEFING_SERVER_JAR` 指定）。
`prepare:voice` 仅在开发期需要真实语音输入时手动执行（单元测试、mock 冒烟不需要；打包脚本 `package-windows.ps1` 会自动调用）；它从 GitHub Release 下载固定版本的 sherpa-onnx 运行时与中文模型并按 SHA-256 校验，产物写入已忽略的 `desktop/build/voice/`，下载归档按 SHA-256 缓存在 `%TEMP%\briefing-dl-voice-*.tar.bz2`（约 71 MiB，可删除）。
若 Electron 45 首次懒下载二进制失败，可设置镜像后重试：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
node node_modules/electron/install.js
```

## 开机自启动

右键托盘图标，在菜单中选择“开机自启动”即可切换。该开关写入当前 Windows 用户的登录项。
开发模式下名称为 `AI Briefing (Dev)`，打包版为 `AI Briefing`；关闭时会移除对应登录项。
开启后应用按正常启动方式显示卡片，不会静默启动。

## 内容偏好与点击记录

首次启动会显示话题选择弹窗，默认勾选 AI/编程/产品；之后可点击卡片右上角的“设置”按钮或托盘“设置…”在设置页面统一调整内容偏好、运行模式（离线/在线）与 AI 摘要配置。
偏好保存到 `<BRIEFING_DATA_DIR>/preferences.json`，新闻点击记录追加到同目录的 `interactions.jsonl`。

在线采集生成简报时，本地 Java 后端会按已选话题和近期点击频率对候选新闻排序，再交给本地摘要或 LLM；
偏好/点击字段不会作为结构化数据发送给模型，但模型会看到已排序的候选列表，列表顺序本身会体现个性化。
整个过程不依赖推荐服务器；离线 fixture 是固定演示数据，个性化主要作用于启用 `BRIEFING_OFFLINE=false` 后的在线采集模式。
点击记录只保留标题、摘要与来源，不保存结构化 URL 字段；摘要原文若包含 `https://` 等链接文本，会按文本原样保留。
点击日志超过 1MB 时会轮转，只保留最近 1000 条；Java 后端每次读取最近 1000 条。
偏好文件缺失但 `interactions.jsonl` 仍存在时，点击权重仍会参与排序，首次引导不会因此跳过。
同一篇新闻命中多个已选话题时偏好分会累加；如果全选所有话题，基础偏好分会普遍提高。
设置页可用“恢复默认话题”（确认后仅替换为默认 `['ai','dev','product']`，不重新触发首次引导），并可关闭“记录点击以个性化排序”：
此时 `preferences.json` 写入 `click_personalization: false`，桌面端 `recordClick` 不再追加 `interactions.jsonl`，Java `PersonalizationService`
也忽略既有/新增点击记录（仅保留话题加权）；字段缺失、非布尔或旧文件默认 `true`，与旧行为兼容。

## 设置页面

- **入口与面板**：报头右侧“设置”按钮（`#settings-button`，替换原话题弹窗按钮）与托盘菜单“设置…”；首次引导未完成时仍强制先完成话题选择。
  `#settings-modal`（`role="dialog"`、`aria-modal`、`aria-labelledby`/`aria-describedby`）为单列滚动 + 吸底操作栏，打开时 `#app` 设为 `inert`、
  焦点陷阱、Esc 按“内联确认 > 放弃修改确认 > 关闭面板”顺序处理且不触发隐藏窗口。面板打开期间主进程暂停失焦自动隐藏（便于切换到密码管理器复制 Key）；
  显式隐藏/关闭窗口时主进程推送 `settings:close` 强制关闭面板并丢弃草稿/新输入 Key、取消在途测试连接。打开设置时先取消在途语音识别。
- **精简文案**：设置页与主卡片遵循高度凝练原则——报头仅保留品牌标题 `AI 简报`、节日徽标与设置/隐藏按钮（移除顶部 `AI BRIEFING / 每日简报` kicker 与右上角重复的 `手动刷新·日期` 副标题）；`今日要点` 不再带英文 `THE BRIEF`；天气、空状态与设置分区标题去除装饰性英文；设置项说明压缩为 1 句直接提示，默认/设置页值不再重复显示来源行（仅环境变量覆盖时显示来源提示），各分区顶部不再重复长篇“生效方式”段落（在线模式帮助内保留一句“模式变化保存后自动重启本地服务”，端口/数据目录/代理仍由环境变量并重启应用修改）。
- **内容偏好**：话题复选（复用同一 `topicCatalog`/校验；空选保存不发 IPC、行内提示“请至少选择一项内容偏好”并聚焦）、恢复默认话题（确认，默认焦点在取消）、
  点击个性化开关、点击记录条数/字节数/最近时间（主进程只返回统计，不回传明细）、清空点击历史（确认文案含条数与不可恢复提示、默认焦点在取消；
  幂等删除 `interactions.jsonl`，不影响 `preferences.json`/`onboarded`，成功后 toast“点击历史已清空”）、只读数据目录与文件名、隐私说明。
  保存内容偏好不重启后端，toast 提示“内容偏好已保存，下次生成生效”。
- **运行模式（离线/在线）**：`运行模式` 分区提供“在线模式”开关（`#settings-online-mode`），默认离线（fixture 演示数据）。开关状态对应 `settings.json` 的 `offline`（`true`=离线）。保存时如**有效运行模式**发生变化（在线↔离线），主进程写入 `settings.json` 并调用 `backendManager.retry({ force: true })` 重启本地 Java 服务，`BackendManager` 每次启动/重启通过 `offlineProvider` 动态解析并注入 `BRIEFING_OFFLINE=true/false`（切换回离线同样重启以回到 fixture）；仅保存模式偏好但有效模式未变化时不重启。
  分区简明显示 `当前：离线/在线（默认/设置页/环境变量）`；**实际生效模式以最近一次 Java 后端就绪时的模式为准**（主进程在后端 `ready` 时把 `BackendManager` 的 `launchInfo.offline` 传给 `SettingsService.markBackendReady`，不重新读取可能已变更的设置目标），保存成功但因生成竞态/重启失败未切换时显示 `当前：离线 · 已保存为在线，待重启本地服务`，再次保存相同模式会重新触发重启而不会误判 unchanged。主进程在后端状态变为 `stopped`/`failed`（含重启失败停掉旧后端）时调用 `SettingsService.markBackendStopped()`，失效已生效 LLM 指纹并记录 `backendStopped`：此后视图 `offlineSetting` 返回 `backendStopped=true`、`pendingRestart=true`、`effectiveKnown=false`，状态文案为 `本地服务未运行：已保存为…，请重新保存设置重试重启本地服务`，不再声称“当前生效”，且之后任何保存（切回原模式、仅改偏好、相同配置）都会强制 `retry({force:true})` 重启本地服务而不能返回 unchanged；正常重启的 `starting` 不标记停止，成功 `ready` 后由 `markBackendReady` 清除 `backendStopped`/`pendingRestart` 并恢复指纹。初始尚未观测到 ready 时保持 `backendStopped=false`、`effectiveKnown=true` 的回退视图。外部后端不跟踪实际生效/待重启（`pendingRestart`/`backendStopped` 恒为 false，`effectiveKnown=false` 且 `externalBackend=true`），界面不显示桌面端推算的离线/在线，而明确提示 `外部后端模式：桌面端不管理运行模式，以下开关仅保存偏好，修改后需重启外部服务生效`，并隐藏 `#settings-online-mode-override` 与 `#settings-offline-notice`（仅保留 `#settings-external-notice`），`formatOfflineNoticeText` 对本地后端停止返回 `本地服务未运行：AI 摘要仅在线采集时调用；请重新保存设置重试重启本地服务。`、对外部后端返回空串。环境变量 `BRIEFING_OFFLINE` 非空时优先于设置页并显示 `由环境变量 BRIEFING_OFFLINE 覆盖，移除前不生效`，此时开关修改仍写入 `settings.json` 但不生效也不触发重启，移除环境变量后生效。外部后端模式不重启并返回 `external-not-applied`，提示自行重启外部服务。生成任务进行中且切换会重启本地服务时阻止模式/AI 保存（内容偏好仍保存），写入后重启前再次复核。
- **AI 自动摘要**：启用开关、Base URL（默认 `https://api.deepseek.com`，自动追加 `/chat/completions`；仅 HTTPS，回环 HTTP 例外与 Java
  `OpenAiCompatibleClient` 规则一致；拒绝 userinfo/查询串/片段/控制字符/超长）、模型名（默认 `deepseek-chat`，≤128 字符）、
  API Key（`type=password`、`autocomplete=new-password`、永不回显/预填；显隐切换只作用于当前新输入；可清除已保存 Key，需确认，保存后生效）、
  高级超时（1000–120000ms 整数，默认 20000）、只读端点预览；默认/设置页值不再重复显示来源行，仅在环境变量覆盖时显示 `由环境变量 X 覆盖，移除前不生效（当前：…）`，非法环境变量在 AI 分区顶部以 `role=status` 警告提示。所有校验在渲染层行内提示且主进程为准。
- **测试连接**：使用当前表单草稿（Base URL/模型/超时/新输入 Key；Key 为空时回退当前有效 Key：环境变量优先，其次已保存 Key）；
  对**未被用户编辑**（仍等于设置页保存值/默认值）且被环境变量覆盖的字段，主进程按合并后的生效值请求，避免把环境变量 Key 发往设置页里的默认端点；用户显式修改后的草稿优先；传入草稿 Key 时不会解密已保存密文；
  主进程 `lib/llm-connection-tester.js` 仅发送 `POST <base>/chat/completions`、`stream:false`、`max_tokens:1` 的合成 `ping` 消息；
  不跟随重定向、TLS 校验证书、总超时与 256 KiB 响应上限、单飞并可通过 `settings:setPanelOpen(false)`/关闭/隐藏取消；
  成功显示“连接成功（模型：X，耗时 N ms）”，401/403/404/429/5xx/超时/TLS/网络/非法响应均映射为固定文案（可含 HTTP 状态码/耗时），
  绝不返回 Key、Authorization、上游响应体或原始异常。结果不写日志/设置。
- **保存与生效**：非敏感设置与运行模式原子写入 `<DATA_DIR>/settings.json`（`{version:1, llm:{enabled,baseUrl,model,timeoutMs}, offline: boolean, updated_at}`；旧版缺少 `offline` 时按默认离线 `true` 兼容读取，非法值忽略）；
  API Key 经 Electron `safeStorage.encryptString`（Windows DPAPI）加密后写入独立密文文件 `<DATA_DIR>/secrets/llm-key.dat`（带版本头，二进制原子替换，
  临时文件只含密文；禁止 `setUsePlainTextEncryption`）。主进程不长期缓存明文 Key：启动/重启 Java 子进程与测试连接回退已保存 Key 时各解密一次；打开设置读取视图时为判定密文是否可解密（`undecryptable` 提示）会做一次校验但不保留明文；不写日志/状态快照/SQLite/HTTP 请求体。
  - 在线模式 + 托管后端保存 AI 配置（含替换/清除 Key）且生效配置变化时，或**运行模式发生变化**（在线↔离线）时，主进程调用 `backendManager.retry({ force: true })` 停止旧启动/旧进程并重启后端，注入合并后的
    `BRIEFING_LLM_*` 子进程环境变量（`BRIEFING_LLM_API_KEY` 统一承载有效 Key、`DEEPSEEK_API_KEY` 显式删除），并由 `offlineProvider` 在启动瞬间解析最新 `BRIEFING_OFFLINE`；即使后端处于 `starting` 也以最新配置重新启动。
    重启成功界面关闭并 toast“设置已保存并生效”；重启失败保持已保存设置并显示“设置已保存，但本地服务重启失败：<原因>；可重新保存设置重试重启本地服务”，不提示保存失败，**且不锁定保存按钮/表单**，用户可在同一面板直接再次点击保存重试重启。重复保存相同模式/配置（已生效）不重启。
    LLM 环境指纹同样区分“本次 spawn”与“实际生效”：`getChildLlmEnv()` 只记录 spawn 指纹，只有后端 `ready`（或 `retry` 成功）后才提升为已生效指纹；spawn 失败/启动超时/生成竞态不会误记已生效。`retry` 失败/抛错或主进程收到 `stopped`/`failed` 状态时会标记 `_backendStopped` 并清空已生效/spawn 指纹，不再回退已保存配置比较，因此重新保存相同 AI 配置、仅改偏好或切回原运行模式都会触发 `retry({force:true})` 重启并在成功后清除停止/待重启状态（不再出现“报已保存但永不重试”或旧后端已停仍判 unchanged）。
  - 生成任务进行中（`last_attempt.status` 为 `queued`/`running`）保存：仅当保存会重启本地服务（运行模式变化，或在线生效下 AI 配置变化；外部后端除外）时，在写入前检查一次并在停止/重启后端前再次复核；命中时跳过 AI 设置/运行模式/Key 写入与重启，但内容偏好仍保存，返回 `apply.state='blocked-generating'` 并提示“正在生成简报，请稍后再保存需重启本地服务的设置”；离线模式下仅保存 AI 配置不重启、不被生成任务阻止。若竞态发生在写入后，返回 `failed` 提示“设置已保存，但正在生成简报，未重启本地服务；请在生成完成后重新保存设置重试重启，或重启应用”，面板保持可编辑可重试。
  - 离线模式（默认）：允许编辑/测试/保存，AI 配置生效变化返回 `deferred-offline` 并提示“当前离线模式：AI 摘要仅在线采集时调用；设置已保存，在设置页开启在线模式并保存后生效”，不重启后端；在设置页开启在线模式并保存会按上一条重启本地服务生效；若离线来自环境变量 `BRIEFING_OFFLINE` 覆盖，提示改为“当前由环境变量 BRIEFING_OFFLINE 强制离线…移除或调整该环境变量并重启应用后生效”。设置页离线提示（`#settings-offline-notice-text`）由纯函数 `formatOfflineNoticeText(ai)` 按状态动态渲染：环境变量强制离线、外部后端（含两者叠加）、已保存在线但待重启（实际仍离线）、默认离线四种文案，不再固定提示“开启在线模式并保存”导致矛盾；
    外部后端模式：运行模式变化返回 `external-not-applied`；AI 配置变化在离线时返回 `deferred-offline`（离线优先，提示开启在线模式/移除环境变量），在线时返回 `external-not-applied`。两种 `external-not-applied` 均提示需自行用对应环境变量重启外部服务；外部后端不跟踪实际生效模式/待重启/停止状态（`pendingRestart`/`backendStopped` 恒为 false、`effectiveKnown=false`），模式偏好保存后重复保存视为 unchanged；设置页不显示桌面端推算的“当前生效”模式/环境变量覆盖生效值/离线提示，仅保留外部后端提示（设置保存与外部重启指引）。
  - `safeStorage` 不可用或加密失败/清除失败：拒绝保存/清除 Key、不回退明文；非敏感字段照常保存，主进程返回 `{ok:true, data:{partial:true, savedParts:{preferences,settings,key}, keyError, view, apply:{state:'failed', message}}}`（如“设置已保存，但 API Key 未保存：当前系统无法安全加密保存 API Key…”）；面板保持打开、同步已保存的非敏感字段到基线、保留 Key 输入/清除标记与错误提示以便稍后重试。AI 设置保存失败但偏好已保存时同样返回 `partial:true` 并同步偏好。仍可用会话内输入 Key 测试连接。
    密文损坏/跨用户复制无法解密时视为无应用内 Key（`keyState='undecryptable'`）并提示重新输入，不自动删除密文；重新输入保存可覆盖修复。
    已确认“清除已保存 Key”后在 Key 输入框输入又清空，仍恢复为待清除标记（不会静默取消清除）。
- **环境变量优先级（环境变量显式覆盖 > 设置页 > 默认）**：

  | 配置项 | 环境变量（有效非空才覆盖） | 设置页 | 内置默认 |
  |---|---|---|---|
  | 启用开关 | `BRIEFING_LLM_ENABLED`（与 Spring 绑定一致：`true/on/yes/1` 与 `false/off/no/0`，忽略大小写/空白；非法值忽略并显示警告） | `settings.json` | `true` |
  | Base URL | `BRIEFING_LLM_BASE_URL`（合法地址规范化后覆盖；非法但非空的值**不回退默认**，保持显式覆盖并警告，测试连接/后端会拒绝该无效地址以防 Key 外发） | `settings.json` | `https://api.deepseek.com` |
  | 模型名 | `BRIEFING_LLM_MODEL`（合法模型名覆盖；非法但非空的值保持显式覆盖并警告，测试连接会拒绝） | `settings.json` | `deepseek-chat` |
  | API Key | `BRIEFING_LLM_API_KEY` > `DEEPSEEK_API_KEY`（非空） | `secrets/llm-key.dat`（可解密时） | 未配置 |
  | 超时 | `BRIEFING_LLM_TIMEOUT_MS`（正整数） | `settings.json`（1000–120000） | `20000` |
  | 离线/在线 | `BRIEFING_OFFLINE`（非空即覆盖：仅显式 `false` 忽略大小写/空白表示在线，其它非空值均离线） | `settings.json` 的 `offline`（设置页“在线模式”开关，默认 `true` 离线） | 离线 |

  设置页返回 `sources`/`overrides`/`warnings`，UI 仅在字段被环境变量覆盖时展示来源与当前生效值，环境变量非法时显示简短可读警告；测试连接与子进程启动都以合并后的有效配置为准（测试连接对未编辑字段使用生效值，已编辑草稿优先）。环境变量 Key 不会被复制到密文文件，
  清除已保存 Key 不影响环境变量 Key。
- **IPC / preload 边界**：新增 `settings:get`、`settings:save`、`settings:testAiConnection`、`settings:clearClickHistory`、`settings:setPanelOpen`
  与主进程推送 `settings:open`/`settings:close`；`window.briefing` 仅新增 `getSettings`/`saveSettings`/`testAiConnection`/`clearClickHistory`/
  `setSettingsPanelOpen`/`onOpenSettings`/`onCloseSettings`，仍为冻结白名单对象；主进程严格校验纯对象/允许字段/类型/长度/枚举，来源仍仅信任主窗口。
  `settings:get`/`save` 返回值绝不包含 Key 或密文（仅 `hasSavedKey`/`keyState`/`source`/`envKeyName`）。
- **主要模块**：`lib/llm-config.js`（URL/模型/超时/Key 校验、回环判断、环境变量合并、子进程 env 生成、`resolveEffectiveOffline` 离线/在线模式合并）、`lib/ai-settings.js`（`settings.json`（含 `offline`）与
  `safeStorage` 密文存储/降级）、`lib/llm-connection-tester.js`（测试连接）、`lib/settings-service.js`（聚合视图、运行模式解析 `isOfflineEffective`、保存编排、生成中保护、重启、测试单飞/取消）、
  `lib/preferences.js`（点击统计/清空/点击个性化/恢复默认）、`lib/backend-manager.js`（`llmEnvProvider`/`offlineProvider` 每次启动注入，不记录/不外泄）、
  `renderer/format.js`（与主进程一致的校验/展示纯函数）、`renderer/app.js`（设置状态机/焦点/确认/运行模式/Key 生命周期，Key 只存在输入框与局部变量）。

## 界面设计（Anthropic editorial）

桌面卡片采用 **Anthropic 产品设计 / calm frontier editorial** 方向：暖象牙纸面、石板灰结构、克制的 clay 强调与仅作辅助的 muted sky，
整体像一份前沿研究简报 / 编辑手记，而不是 SaaS 仪表盘。

- **主题与版面（420×680 无边框置顶卡片）**：暖象牙纸面 `#F7F5EF` + 近白 tonal surface `#FCFBF8` + hairline 边框 `#D8D4C9` + 8–14px 柔和圆角；
  不用渐变按钮、玻璃拟态、厚重阴影/发光或旧蓝紫配色，层级由留白、tonal surface 与发丝线建立。
  自上而下：报头（serif 品牌标题 + 节日徽标 + 右侧设置/隐藏按钮，可拖拽；去除顶部 kicker 与重复副标题）→ 内容区纵向滚动：
  日期/slot/生成时间 → 天气 metric strip（大号 mono 温度 + 城市/高低温/降水/AQI 三栏 hairline 分隔；不可用时显示说明）→
  serif 关键结论（`今日要点`）→ 晚报待办提醒 note card → 今日要闻（mono 序号/来源/时间 → serif 标题 → sans 摘要 → 内联“查看原文”）→
  数据源状态（细线列表 + 状态点）→ 待办（输入框 + 麦克风语音键入按钮 + clay 添加按钮、可选的北京时间截止时间 `datetime-local` 输入与“临近截止时发送系统提醒”提示、
  截止/提醒时间展示、小复选框、内联编辑/删除）→ 固定底栏（mono 更新状态 + clay“立即刷新”按钮）。
  内联编辑同时提供文本框与 `datetime-local` 截止输入（预填当前 `due_at`），保存时只提交发生变化的字段（清空截止发送 `due_at: null`），
  本地校验截止格式与“必须晚于当前时间”并聚焦对应输入；有 `due_at` 时显示“截止 MM-DD HH:mm”（`reminder_at` 同/跨日追加“提醒 HH:mm/MM-DD HH:mm”），
  仅有旧 `due_date` 时继续显示“截止 YYYY-MM-DD”。
- **节假日主题**：北京时间下，元旦（1 月 1 日）、春节（农历正月初一，2020–2050 查表）与圣诞节（12 月 25 日）在当天及前后 3 天
  自动启用对应主题：报头显示节日徽标，卡片切换节日色板并使用半透明磨砂卡片，叠加纯 CSS/SVG 的节日装饰（无外部图片/字体/网络请求）；
  跨零点或窗口重新显示时自动刷新，主进程窗口底色同步，`prefers-reduced-motion` 下关闭动画。纯逻辑在 `renderer/holiday.js`（主进程与渲染进程共用）。
- **状态与语义**：旧快照（warn 琥珀色）与刷新中（sky 信息色）提示条、首次失败/加载失败/后端不可用（独立红棕错误色，绝不复用 clay）、
  empty/loading/stale/refreshing/generating/fatal 状态全部保留；toast 浮于底栏上方，轻量但可读；主操作 clay 只用于“立即刷新 / 添加 / 保存 / 重试”等小面积按钮。
- **字体声明（完全本地自托管 WOFF2，`font-display: swap`，CSP `font-src 'self'`，不使用 Google Fonts / 外部网络）**：
  - **Newsreader**（serif）：主标题、节标题、关键结论、新闻标题、待办/空状态/错误面板标题（可变字体，`opsz` + `wght 200–800`，当前仅使用常规体）；
  - **Instrument Sans**（sans）：UI、正文、按钮、标签、输入框、辅助说明（可变字体 `wght 400–700`，当前仅使用常规体）；
  - **IBM Plex Mono**（mono）：KPI、温度/降水/AQI、时间、计数、序号、来源/方法/证据标签与数据数值（400/500），统一启用 `tabular-nums`；
  - 文件位于 `renderer/fonts/`：`newsreader-latin-standard-normal.woff2`、`instrument-sans-latin-wght-normal.woff2`、
    `ibm-plex-mono-latin-{400,500}-normal.woff2`、`LICENSE-Newsreader.txt` / `LICENSE-InstrumentSans.txt` / `LICENSE-IBMPlexMono.txt`（均为 OFL-1.1）与来源说明 `fonts/README.md`；
    安装包另在 `resources/THIRD-PARTY-NOTICES.txt` 放置可浏览的第三方许可汇总（字体 + 本地语音识别组件/模型；源文件 `desktop/THIRD-PARTY-NOTICES.txt`，语音组件许可原文见 `desktop/third-party/` 与安装包 `resources/third-party/`）；未使用的 italic 字体已移除。
    文件取自 npm `@fontsource-variable/newsreader@6.0.2`、`@fontsource-variable/instrument-sans@6.0.0`、`@fontsource/ibm-plex-mono@6.0.1` 的 latin 子集，
    复制后不保留任何字体 npm 运行时依赖。三套字体均不含 CJK：中文按字体栈回退到系统 `Noto Serif SC` / `Source Han Serif SC` / `Songti SC` / `SimSun`（serif）与
    `Noto Sans SC` / `PingFang SC` / `Microsoft YaHei`（sans 及 mono 元素中的中文）；字体缺失或加载失败时按栈优雅回退到系统 serif / sans-serif / monospace。
- **设计 tokens**（集中在 `renderer/style.css` 顶部 `@font-face` 之后的 `:root`，页面颜色只通过变量引用，便于后续换主色）：
  - 字体与形状：`--font-serif` / `--font-sans` / `--font-mono`；`--weight-regular(400)` / `--weight-medium(500)` / `--weight-semibold(600)`；
    `--radius-xs(6px)` / `--radius-sm(8px)` / `--radius-md(10px)` / `--radius-lg(14px)` / `--radius-pill`；
  - 中性色：`--color-bg #F7F5EF`、`--color-surface #FCFBF8`、`--color-surface-2 #F0EDE4`、`--color-surface-3 #E8E4D9`、`--color-surface-hover #FFFFFF`、
    `--color-text #1F1F1D`、`--color-text-muted #625F58`、`--color-text-faint #6E6A61`、`--color-border #D8D4C9`、`--color-border-subtle/-strong`；
  - 强调色：`--color-clay #C96442`（装饰/图形，不用于正文）、`--color-clay-strong #B4552F`（主按钮底色与焦点环，白字 4.9:1）、
    `--color-clay-text #9A4629`（纸面上的 clay 文字 5.9:1）、`--color-clay-soft #F3E5DE`、`--color-on-clay #FFFFFF`；
    `--color-sky #6A8FA8` 与 `--color-sky-text/-soft/-border` 仅作辅助信息与晚报标签；
  - 语义色：`--color-danger #9E3B2D`（错误态，独立红棕）、`--color-warn #8A5A2B`（旧快照）、`--color-ok #4C6B4F`（正常/完成）及各自 `-soft/-border`；
    `--color-focus #B4552F`；`--shadow-toast` 为唯一投影（极轻）。
- **暗色模式**：`@media (prefers-color-scheme: dark)` 定义 warm-black desk tokens（`--color-bg #1B1A18`、`--color-surface #22211E`、`--color-text #EDE9E0`、
  `--color-clay-strong #E08A6B` 配深色文字 `--color-on-clay #1B1A18`，danger/warn/ok/sky 同步提亮）。亮/暗两套配色的正文、次要文字、可用按钮与状态色均按 WCAG AA（≥ 4.5:1）核算；禁用/忙碌按钮使用不透明 token（不再整体叠加 opacity）；主按钮禁用态改用中性 tonal surface + muted 文字，与可用 clay 主按钮明确区分；状态文字同样保持 ≥ 4.5:1（WCAG 对禁用控件另有豁免）。
  已用 `nativeTheme.themeSource = 'dark'` 截图核对 tokens 与层级。`main.js` 按 `nativeTheme.shouldUseDarkColors` 设置窗口首帧背景并监听系统主题变化，避免暗色下首帧亮底。
- **Windows 11 卡片适配**：无边框窗口保持 `roundedCorners: true` 与暖象牙底色，与系统圆角窗口协调；1px 内描边 + 10–14px 组件圆角；
  报头/底栏贴边、内容区独立纵向滚动（克制的 8px 细滚动条）。不改变窗口尺寸、置顶、失焦隐藏与托盘逻辑；内容偏好/点击记录通过新增的本地 IPC 与文件存储接入。
- **可访问性**：`:focus-visible` 统一为 clay 描边 2px + `outline-offset: 2px`（按钮、隐藏按钮、新闻条目、输入框、图标按钮）；
  新闻条目支持点击与 Enter/Space 打开原文（仍经 preload → 主进程外链白名单校验）；`prefers-reduced-motion: reduce` 下取消过渡/动画；
  错误/空/加载/禁用态完整；长文本使用 `overflow-wrap: anywhere`、来源状态合理省略；新闻摘要不截断（完整显示后端允许的 300 码点摘要），由内容区纵向滚动承载；中文/数据标签最小字号 11px。

**截图与验证**：

```powershell
cd desktop
npm.cmd test
$env:BRIEFING_SMOKE_SCREENSHOT_DIR = "$env:TEMP\briefing-shots"
npm.cmd run test:smoke:mock   # happy 首屏 00 + 限时待办 10/11 + states 01–08 + backend-down 09-backend-down
npm.cmd run test:smoke        # Electron + 真实 Java 后端，同样支持首屏截图
```

- 截图前等待 220ms 让 CSS 颜色过渡稳定；`BRIEFING_SMOKE_SCREENSHOT_DIR` 对 `mock/happy`、`mock/states`、`mock/backend-down` 与真实 `real/happy` 均生效。
- 暗色与交互态（键盘 focus-visible、编辑态、toast）可用临时 Electron 脚本以 mock preload 加载 `renderer/index.html` 并设置 `nativeTheme.themeSource = 'dark'` 截图核对；`window.briefing` 正式接口不变。

## 目录

| 路径 | 说明 |
|---|---|
| `main.js` | 主进程入口：数据目录/AppUserModelId、窗口、托盘、通知、打开固定日志文件、后端托管与 IPC 注册 |
| `preload.js` | `contextBridge` 暴露有限的 `window.briefing` API（不暴露 `ipcRenderer`/令牌/路径） |
| `lib/api-client.js` | 原生 `http` 客户端：`X-Briefing-Token`、无 `Origin`、统一包络解析、错误归一化（含到期提醒查询/确认） |
| `lib/autostart.js` | 开机自启动：封装 Electron 登录项读写，区分打包版/开发期参数，兼容 Windows `launchItems` 状态 |
| `lib/preferences.js` | 内容偏好与点击记录的本地文件存储、话题目录与输入校验、点击统计/清空、点击个性化开关（`click_personalization`）与恢复默认话题 |
| `lib/llm-config.js` | LLM 配置纯函数：Base URL/模型/超时/Key 校验（与 Java 回环规则一致）、环境变量/设置页/默认值合并、子进程 `BRIEFING_LLM_*` env 生成、端点拼接 |
| `lib/ai-settings.js` | `AiSettingsStore`：`settings.json` 原子读写与损坏回退；`safeStorage` 注入式密文存储（`secrets/llm-key.dat`，版本头+原子替换，不可用/损坏不降级明文） |
| `lib/llm-connection-tester.js` | 测试连接：仅 `POST <base>/chat/completions` 合成 ping，HTTPS/回环例外、不跟随重定向、超时/取消、256 KiB 上限、固定脱敏错误码/文案 |
| `lib/settings-service.js` | 设置页主进程编排：脱敏聚合视图、严格入参校验与保存（Key 最后写入）、环境变量优先级、生成中保护、在线托管重启、离线/外部提示、测试连接单飞/取消 |
| `lib/reminder-manager.js` | 限时待办到期提醒轮询器：仅后端 ready 时每 20s 查询到期提醒，通知成功才 ack，失败安全日志/重试、防重入（纯 Node 可单测） |
| `lib/backend-manager.js` | 生成 64 位 hex 令牌、端口预检、启动 Java 子进程、归属确认式就绪探测、stderr 诊断、日志脱敏、超时/退出/重试、传递 `BRIEFING_LLM_PROMPT_PATH` |
| `lib/ipc-handlers.js` | IPC 通道（含内容偏好、点击记录、`settings:*` 设置页通道、`app:openLogs`、`voice:start`/`voice:finish`/`voice:cancel`）、入参校验、外链策略调用、通知文案、来源校验（与 Electron 解耦便于单测） |
| `lib/voice-input.js` | 语音键入管理器：调用 Windows PowerShell 录音/本地 sherpa-onnx 识别脚本、就绪通知、一次性临时目录与延迟重试清理、仅语音→文本录入、错误映射/超时/取消/单会话与安全日志 |
| `lib/voice/recognize.ps1` | 纯 ASCII 的本地离线语音识别脚本（waveIn 录音 + VAD/静音裁剪 → 临时 WAV → 随包 sherpa-onnx 中文模型，运行后删除临时 WAV；不联网；兼容非 ASCII 路径） |
| `scripts/prepare-voice.ps1` | 按固定版本与 SHA-256 下载/校验 sherpa-onnx 运行时（`bin/`）与中文 zipformer-ctc int8 模型（`model/`）到 `desktop/build/voice/`（gitignored） |
| `third-party/` | 随包语音组件的许可原文：`sherpa-onnx-LICENSE.txt`（Apache-2.0）、`onnxruntime-LICENSE.txt`（MIT） |
| `lib/url-policy.js` | 外链协议白名单（仅 `http:`/`https:`） |
| `lib/runtime-paths.js` | 开发期/打包期资源路径解析（server jar、fixtures、prompt、语音脚本/引擎目录、bundled JRE、cwd 与显式 env 优先级） |
| `renderer/` | 原生 HTML/CSS/JS 界面（无框架）；`style.css` 集中管理 `@font-face` 与设计 tokens；`format.js` 为可单测的纯展示逻辑；`holiday.js`/`holiday.css` 提供节假日主题与装饰 |
| `renderer/fonts/` | 本地自托管的 Newsreader / Instrument Sans / IBM Plex Mono WOFF2（latin 子集）、OFL-1.1 许可与来源说明 `README.md` |
| `assets/` | `tray.png`（16×16）、`tray@2x.png`（32×32）、`icon.png`（256×256）、`icon.ico`（多尺寸 Windows 图标，`scripts/generate-ico.ps1` 生成） |
| `scripts/` | `build-jre.ps1`（jlink 精简 JRE）、`prepare-voice.ps1`（本地语音引擎/模型）、`package-windows.ps1`（Maven + jlink + 语音资源 + electron-builder）、`generate-icons.ps1`、`generate-ico.ps1` |
| `test/` | Node 单测（`*.test.mjs`）、模拟后端、冒烟钩子与启动器、打包产物冒烟 `run-packaged-smoke.cjs` |

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `BRIEFING_DATA_DIR` | `%APPDATA%\briefing-card` | 应用数据目录（同时设为 Electron `userData` 并传给后端） |
| `BRIEFING_SERVER_JAR` | 开发期 `..\server\target\briefing-server-0.1.0.jar`；打包期 `resources\server\briefing-server-0.1.0.jar` | Java 后端 jar（显式 env 优先） |
| `BRIEFING_FIXTURES_DIR` | 开发期 `..\data\fixtures`；打包期 `resources\data\fixtures` | 传给后端的离线演示 fixture 目录（显式 env 优先） |
| `BRIEFING_LLM_PROMPT_PATH` | 开发期 `..\prompts\morning.txt`；打包期 `resources\prompts\morning.txt` | 在线模式 LLM 提示词路径；显式 env 优先于 bundled/dev 路径，由主进程传给 Java 子进程 |
| `BRIEFING_VOICE_SCRIPT` | 开发期 `lib\voice\recognize.ps1`；打包期 `resources\voice\recognize.ps1` | 语音键入 PowerShell 脚本路径；仅未打包的开发/冒烟环境可覆盖，打包产物（含 packaged smoke）忽略该变量并固定使用 bundled 脚本；主进程只以参数数组传给 `powershell.exe -File` |
| `BRIEFING_VOICE_ENGINE_DIR` | 开发期 `desktop\build\voice`；打包期 `resources\voice` | 本地语音识别引擎目录（含 `bin\sherpa-onnx-offline.exe`、`onnxruntime*.dll` 与 `model\model.int8.onnx`、`model\tokens.txt`）；仅未打包的开发/冒烟环境可覆盖，打包产物忽略该变量；主进程只以参数数组传给脚本 |
| `BRIEFING_DISABLE_VOICE=1` | 未设置 | 禁用语音键入（`voice:start` 返回 `VOICE_DISABLED`；冒烟测试默认设置，happy/real 场景改用测试脚本） |
| `BRIEFING_PORT` | `18080` | 本地后端端口；托管模式下启动前会预检占用，被占用时提示改用其它端口 |
| `BRIEFING_OFFLINE` | `true`（离线；设置页“在线模式”开关默认关闭） | 传给 Java 后端的离线开关：默认 `true` 使用离线 fixture；非空时显式覆盖设置页运行模式（仅 `false` 忽略大小写/空白表示在线，其它非空值均离线）；设置页切换在线模式后保存会自动重启后端并注入 `BRIEFING_OFFLINE=false`（启用在线采集 8.3+ 与 LLM 摘要生成 8.4） |
| `BRIEFING_LLM_API_KEY` / `DEEPSEEK_API_KEY` | 未设置 | 在线模式下 LLM 密钥；非空时显式覆盖设置页已保存 Key（`BRIEFING_LLM_API_KEY` 优先）；主进程只在合并配置/启动子进程/测试连接时按需使用，不打印、不写日志、不传给渲染进程；子进程统一通过 `BRIEFING_LLM_API_KEY` 接收并删除 `DEEPSEEK_API_KEY` |
| `BRIEFING_LLM_BASE_URL` | `https://api.deepseek.com`（设置页/默认） | LLM 服务根地址（OpenAI 兼容，自动追加 `/chat/completions`）；非空且合法时覆盖设置页 |
| `BRIEFING_LLM_MODEL` | `deepseek-chat`（设置页/默认） | 模型名；非空且合法时覆盖设置页 |
| `BRIEFING_LLM_ENABLED` | `true`（设置页/默认） | `true`/`false`（忽略大小写/空白）；非空合法时覆盖设置页；关闭时在线生成使用本地摘要策略，不发起 LLM 请求 |
| `BRIEFING_LLM_TIMEOUT_MS` | `20000`（设置页/默认） | LLM 请求超时（毫秒，正整数）；合法时覆盖设置页（设置页允许 1000–120000） |
| `BRIEFING_STARTUP_TIMEOUT_MS` | `30000` | 等待后端就绪的超时（就绪 = `/api/health` + 用本次令牌访问受保护接口成功） |
| `BRIEFING_EXTERNAL_SERVER=1` | 未设置 | 不启动 Java；令牌取 `BRIEFING_LOCAL_TOKEN`（64 位 hex）、端口取 `BRIEFING_PORT` |
| `BRIEFING_JAVA` | 开发期 `java`；打包期 `resources\jre\bin\java.exe`（存在时，否则回退 `java`） | Java 可执行文件（显式 env 优先） |
| `BRIEFING_KEEP_OPEN=1` | 未设置 | 开发用：关闭“失焦隐藏” |
| `BRIEFING_START_HIDDEN=1` / `BRIEFING_NO_TRAY=1` / `BRIEFING_DEVTOOLS=1` | 未设置 | 启动时不显示 / 不创建托盘 / 允许 DevTools |
| `BRIEFING_REMINDER_POLL_MS` | `20000` | 桌面端轮询到期待办提醒的间隔（毫秒），仅主进程读取；非法/非正值回退默认 20s |
| `BRIEFING_DISABLE_REMINDERS=1` | 未设置 | 禁用桌面端提醒轮询与系统通知（`test/run-smoke.cjs`、`test/run-packaged-smoke.cjs` 自动为冒烟环境设置） |
| `BRIEFING_TODO_REMINDER_LEAD_MINUTES` | Java 后端默认 `15` | 后端在请求未显式提供 `reminder_lead_minutes` 时使用；桌面 UI 新建/推断会显式提交最多 15 分钟且短时截止自动缩小，因此不受该变量覆盖（API 客户端仍可使用） |

启动 Java 时传入：`BRIEFING_LOCAL_TOKEN`（主进程每次启动新生成的 32 字节随机令牌）、
`BRIEFING_DATA_DIR`、`BRIEFING_FIXTURES_DIR`、`BRIEFING_PORT`、`BRIEFING_OFFLINE`、`BRIEFING_LLM_PROMPT_PATH`，
以及由 `SettingsService.getChildLlmEnv()` 合并生成的 `BRIEFING_LLM_ENABLED`、`BRIEFING_LLM_BASE_URL`、`BRIEFING_LLM_MODEL`、
`BRIEFING_LLM_TIMEOUT_MS`、`BRIEFING_LLM_API_KEY`（无 Key 时为删除，同时删除 `DEEPSEEK_API_KEY`，避免子进程误读已清除的 Key）。
其中 `BRIEFING_OFFLINE` 每次启动/重启 Java 子进程时由 `BackendManager.offlineProvider` 调用 `SettingsService.isOfflineEffective()` 动态解析：
优先级为显式非空环境变量 `BRIEFING_OFFLINE` > 设置页保存的 `settings.json` 的 `offline` > 默认离线 `true`；环境变量仅显式 `false`（忽略大小写/首尾空白）表示在线，其它非空值均表示离线。
设置页切换运行模式并保存后，主进程重启后端即注入新的 `BRIEFING_OFFLINE=true/false`；端口、数据目录、代理等启动期参数仍需重启整个应用（渲染层同时提示各分区生效方式）。
令牌只存在于主进程/子进程环境变量与请求头中，不进入日志、IPC 返回值或页面；在线/离线模式不改变请求的 token/无 Origin 安全边界。

**8.4 在线模式与 LLM**：`BRIEFING_OFFLINE=false` 时，日报摘要由 Java 后端调用 LLM 生成（失败时按后端规则回退到旧快照并标记 `is_stale`）。
Electron 每次启动/重启 Java 子进程时通过 `BackendManager` 的 `llmEnvProvider` 解析合并后的有效 LLM 配置并注入子进程 env（见设置页面章节优先级），
API Key 仅在启动瞬间按需从密文解密到内存，不进入 `getLastLaunchInfo()`、状态事件、日志或渲染进程。`BackendManager` 的 provider 异常时记录固定安全日志并回退继承环境。
在线新闻源默认面向泛中文读者，使用官方 RSS/Atom（每源最多 5 条、仅消费 feed 标题/链接/摘要，不抓取正文）：中国新闻网·要闻/财经/国际/社会（`BRIEFING_RSS_CHINANEWS_HEADLINES_URL` / `BRIEFING_RSS_CHINANEWS_FINANCE_URL` / `BRIEFING_RSS_CHINANEWS_WORLD_URL` / `BRIEFING_RSS_CHINANEWS_SOCIETY_URL`）、36氪·快讯（`BRIEFING_RSS_36KR_NEWSFLASH_URL`）、少数派（`BRIEFING_RSS_SSPAI_URL`）。备选源 IT之家（`BRIEFING_RSS_ITHOME_URL`，默认 `https://www.ithome.com/rss/`）与界面新闻（`BRIEFING_RSS_JIEMIAN_URL`，默认 `https://a.jiemian.com/index.php?m=article&a=rss`）在 `application.yml` 中预置但 `enabled: false` 默认不抓取，可分别设置 `BRIEFING_RSS_ITHOME_ENABLED=true` / `BRIEFING_RSS_JIEMIAN_ENABLED=true` 启用。
晚报的“今日还有 N 项未完成 / 今日待办已全部完成”提醒由桌面端本地模板根据待办未完成数量拼接，不调用 LLM，也不写入简报 payload。

### 待办手帐与提醒（桌面端）

- **方案 A 视觉（仅待办区域）**：`#todos-heading` 为“待办手帐”，`.todo-add-shell` 统一包住输入、语音、添加、推断预览与手动截止面板；条目展示为暖纸清单，第一条未完成任务使用浅 clay 高亮，`.todo-due` 用 `todo-schedule-pill` 区分截止、推测、间隔和无期限；底部 `#todo-schedule-footer` 显示最近一次提醒。上方简报标题、日期、天气、今日要点、新闻、来源和数据源 DOM/CSS 不变。
- **本地自然语言推断**：`renderer/format.js` 的纯函数 `inferTodoTime(text, nowMs)` 严格按 UTC+8 解析今天/明天/后天、周几（含 `下个星期五` / `下周星期五`）、`M月D日`、上午/下午/晚上、`:mm`、带上下文的中文 `H点[H分]` 与相对时长；冒号时间与“N 点”共用时段换算（`applyClockPeriod`），支持“明天晚上8:30 / 明晚12:30 / 下午3:30 / 上午9:30 / 今晚8:30”等表达并正确处理跨日，冒号紧邻数字（如编号 `123:45`）不识别为时刻。裸“N 点”必须有日期或时段语境，且排除“第 10 点 / 共 10 点要求 / 十点建议 / 8 点建议 / 9 点注意事项 / 12 点总结”等非时刻用法；“每周五”“每天上午9点”“每日”“每晚”“每月”“每年”“每个工作日”“每隔两小时”等重复规则不产生单次精确提醒（返回 `kind=none` 的 4 小时间隔策略）。相对时长支持“半小时后 / 半小时之后 / 一个半小时后 / 两个半小时后 / 1.5小时后 / 0.5小时后 / 一小时三十分钟后 / 1小时30分后 / 半分钟后”，`formatShanghaiApiTime` 保留秒与毫秒，所有 `kind=exact` 均校验 `dueAt > now`。相对时长与含“提醒我/叫我/通知我/记得提醒”等意图的精确时间按目标时刻到点提醒（`reminder_lead_minutes=0`），其余精确时间默认最多提前 15 分钟。过去表达（昨天/前天/大前天/上周五/上个星期五/上星期一/去年/前年等）直接返回 `kind=none`，不安排未来；负向后顾避免误伤“马上周五 / 提前天气预报 / 目前天气转冷”。“晚上/夜里 1–5 点”解释为次日凌晨（例如晚上1点→次日01:00），晚上12点也落到次日00:00，晚上6点仍为18:00。明确时间返回 `kind=exact`，只有日期返回 `kind=date`（仅 `due_date`，不伪造精确时间），无法判断或歧义表达返回 `kind=none`。无精确时间的默认策略均为 `interval`、240 分钟。推断不调用模型/网络；输入框下方可“修改”预填 `datetime-local`，可“移除”只取消时间推断，手动值优先。
- **手动截止与短时截止**：默认收起在“手动设置截止时间”按钮下，展开后使用 `<input type="datetime-local" step="60">`（标签“截止时间（北京时间，可选）”、提示“临近截止时发送系统提醒”）；`F.isValidLocalDueInput/localDueInputToApi/localDueInputToEpochMs` 严格按北京时间校验，输入必须晚于当前时间，错误会展开面板并聚焦输入。桌面创建/推断的 `due` 任务显式提交 `reminder_mode=due` 和 `F.leadMinutesForDue(dueMs, now)`：默认最多提前 15 分钟，距截止不足 15 分钟时按剩余整分钟缩小提前量，不足 1 分钟时为 0（到点提醒），因此不会刚保存就把提醒排到过去；内联编辑改新截止时间同样使用该提前量；自然语言推断的相对时长与“提醒我/叫我/通知我”意图直接提交 0（到点提醒）。`BRIEFING_TODO_REMINDER_LEAD_MINUTES` 只影响未显式提交 `reminder_lead_minutes` 的后端调用，不覆盖桌面 UI 的选择。输入框获得焦点时 `.todo-add-shell:focus-within` 显示 2px focus 轮廓。
- **提醒契约与旧数据**：`due_at` 与 `due_date` 仍不得同时出现；`due_at` 保持 +08:00 严格格式。新增 `reminder_mode: none|due|interval`、`reminder_lead_minutes: 0–1440`、`reminder_interval_minutes: 15–1440`；`reminder_at` 始终是下一次提醒时刻。V3 迁移 `V3__todo_reminder_modes.sql` 只加列，旧 V1/V2 不变；旧 `due_at + reminder_at` 行回填为 `due`，提前量由两时间戳之差推导并钳制到 `0–1440`（不再硬编码 15），旧无时间行保持 `none`。仅 `due` 使用截止前一次性提醒；`interval` 以 `reminder_at` 为下一次提醒，ack 成功后后端推进到 `now + interval`（重复 ack 幂等）；`due_at` 改新值会切回 `due`（或随提交的 `reminder_mode`）；`reminder_snooze_minutes` 仅 PATCH，保留 `due_at` 但把下一次提醒**重新安排**为 `now + minutes`（不保证晚于原计划，所以 UI 文案是“10 分钟后提醒我”而非“延后”）。PATCH 中 `reminder_lead_minutes` / `reminder_interval_minutes` 可显式传 `null` 清除旧模式覆盖值并向新模式默认值回落；只有实际生效值变化才重排期和重置确认标记，重发相同策略值是 no-op。内容/完成状态 PATCH 不写回 `reminder_at`，避免覆盖并发 interval ack 的推进；`markReminderSent` 仅对仍到期且未改期的 `due` 生效，迟到 ack 不会压制 snooze/改期后的提醒；`done` 待办永不出现在到期查询。
- **显示与稍后提醒**：`describeTodoSchedule(todo, nowMs)` 返回 `{labels:[{tone,text}], nextText}`；`due` 显示“今天 17:00 截止”“提前 30 分钟 · 今天 16:30 提醒”或“到点提醒”，`interval` 显示“每 4 小时”“无期限”或“明天到期（模糊）”并追加“下次提醒 …”。未完成的 `interval` 任务随时显示 10 分钟“10 分钟后提醒我”（`data-testid="todo-snooze"`）；`due` 只有 `reminder_at <= now`（提醒时刻已到）才显示，尚未到点的截止提醒不提供该按钮。响应缺少 `reminder_mode` 时按 `due_at + reminder_at` 回退为 `due`；底栏只列出 `reminder_at > now` 的未来计划，因此已确认但保留旧 `reminder_at` 的 `due` 不会显示为“下一次提醒”。旧的 `formatTodoDue` 保留兼容单测，新版列表使用新函数。节假日主题存在时保留 `.todo-list` 的半透明卡片边框，非节假日仍是手帐式无边框清单。
- 主进程 `lib/reminder-manager.js`：后端状态变为 `ready` 时 `start()`（立即 `poll()` 一次并每 20s 轮询，`BRIEFING_REMINDER_POLL_MS` 可覆盖），
  非 `ready` 状态与退出（`before-quit`/`will-quit`/`app.exit` 前）调用 `stop()`；`poll()` 防重入，调用 `GET /api/todos/reminders/due`
  （带 token、无 Origin），逐条 `await notify(todo)`，仅当通知返回真值才 `POST /api/todos/{id}/reminder-ack`。
  通知失败/返回假值不 ack（下次轮询重试），ack 失败下次可能重发（at-least-once），API/网络/通知异常静默或记录固定安全日志（不打印 token、待办全文或错误消息）。**成功 ack 后**调用可选 `onAcknowledged(todo)` 回调；`main.js` 在该回调中仅向渲染进程发送 `todos:reminderAcknowledged`（payload `{ id }`，不含文本），`preload.js` 暴露 `onTodoReminderAcknowledged(callback)`；`app.js` 在 350ms 防抖后调用 `loadTodosOnly()`（若正在创建/更新则稍后重试），所以 `interval` 在通知后立刻显示后端推进的新 `reminder_at`，底栏也同步刷新。回调失败只记录固定安全日志，不影响 ack 状态或后续待办。
- 系统通知（`showTodoReminder`）：`due` 模式已到截止时间标题“待办已到期”，否则“待办即将到期”，正文为“待办文本 · 截止 MM-DD HH:mm”（按 `Asia/Shanghai` 格式化）；`interval` 模式标题“待办提醒”，正文包含待办文本与提醒节奏，并在北京时间 22:00–08:00 静默（直接返回未展示，**不 ack、不推进**，08:00 后下一轮会补发）。
  点击通知调用 `showMainWindow()`；沿用 `activeNotifications` 引用集合与 60s 兜底释放定时器；标题/正文/图标不包含令牌或路径，
  `todo.text` 仅显示在本地系统通知中。后端只返回未完成且 `reminder_at <= now` 的待办：其中 `due` 只取尚未 ack，`interval` 到点即可再次发送；修改 `due_at` 后可再次提醒。
- 提醒依赖应用常驻托盘（窗口可隐藏）；应用退出期间不发送提醒，下次启动且后端就绪后的首次轮询若仍未确认则补发。间隔提醒的 22:00–08:00 静默只由桌面端 `showTodoReminder` 执行，不修改后端 `reminder_at`。
  `BRIEFING_DISABLE_REMINDERS=1` 禁用桌面端提醒轮询（冒烟测试使用，避免额外接口请求/真实系统通知）。

### 语音键入（只做识别录入）

- 待办输入框旁的麦克风按钮（`#todo-voice`，`aria-pressed`/动态 `aria-label`）点击后先显示“正在准备麦克风…”，脚本完成设备打开与噪声校准真正开始检测人声后经推送事件 `voice:state`（`{state:'listening'}`）切换为“正在聆听，请说话；说完后点一次麦克风结束并识别（Esc 取消）”。聆听中再次点击麦克风会调用 `voice:finish`：主进程在该会话的一次性临时目录写入 `finish.flag`，PowerShell `waveIn` 循环检测到后停止采集但保留已录声音，继续 WAV 写入、裁剪和 sherpa-onnx 识别，最终文字填入待办输入框并聚焦。输入框旁独立的 `#todo-voice-cancel`“取消本次语音”按钮、`Esc`、打开设置/偏好弹窗或隐藏/退出应用才会调用 `voice:cancel` 终止进程树并丢弃录音。准备阶段尚未录音时点击麦克风只提示稍候，可从取消按钮或 Esc 放弃。语音本身仍只做文字录入；填入后与其他输入一样触发本地时间推断，保存仍由用户确认后按 Enter/“添加”，**不自动创建待办、不修改后端契约**。
- 本地识别引擎：随应用分发 **sherpa-onnx v1.13.5**（`bin/sherpa-onnx-offline.exe` + `onnxruntime.dll` + `onnxruntime_providers_shared.dll`，约 19 MiB）与 **zipformer-ctc-small-zh-int8-2025-07-16** 中文模型（`model/model.int8.onnx` + `model/tokens.txt`，约 60 MiB），替代旧版 Windows SAPI 听写，完全离线运行；版本与 SHA-256 固定在 `scripts/prepare-voice.ps1`。`prepare:voice` 仅开发期真实使用语音前需要手动执行（打包脚本 `package-windows.ps1` 会自动调用），产物在 gitignored 的 `desktop/build/voice/`（5 个文件约 78.8 MiB），打包时通过 `extraResources` 复制到 `resources/voice/`（脚本 `recognize.ps1` + `bin/` + `model/`）。下载归档缓存在 `%TEMP%\briefing-dl-voice-*.tar.bz2`（约 71 MiB，可随时删除；SHA-256 匹配时复用，`-Force` 重新校验并解压资产目录，只有缓存缺失或哈希不符才重新下载）。许可原文随包放在 `resources/third-party/`，汇总见 `THIRD-PARTY-NOTICES.txt`。
- 主进程 `lib/voice-input.js` 的 `VoiceInputManager` 仅使用 System32 绝对路径 `powershell.exe` 与 `taskkill.exe`（找不到时失败关闭/回退，不回退 PATH），以参数数组启动 `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <script> -EngineDir <dir> -TempWavPath <wav> -FinishFlagPath <file>` 运行 `lib/voice/recognize.ps1`，并只向子进程传递最小环境变量白名单（`SystemRoot`/`PATH`/`TEMP` 等系统字段，不继承 `DEEPSEEK_API_KEY`、`BRIEFING_*` 等）。`voice:start` 返回统一包络；`voice:finish` 幂等写入 `finish.flag` 并返回 `{finished:true}`，不结束子进程，等待 `voice:start` 的 Promise 成功返回识别文本；`voice:cancel` 才取消并丢弃当前会话，超时/取消/输出过大时通过 `taskkill.exe /PID <pid> /T /F` 终止 PowerShell 及其引擎子进程，再以 `child.kill()` 兜底；同一时间仅允许一个会话，主进程硬超时 20s。脚本缺失/引擎目录缺失/模型缺失/无麦克风/无语音/超时/失败均映射为固定中文提示（`VOICE_UNAVAILABLE`、`VOICE_MODEL_MISSING`、`VOICE_TEMP_PATH_UNSUPPORTED`、`VOICE_NO_AUDIO`、`VOICE_NO_SPEECH`、`VOICE_TIMEOUT`、`VOICE_FAILED` 等）。
- 录音与识别流程：PowerShell 脚本编译并调用 winmm `waveIn`（`WAVE_MAPPER`，16 kHz 单声道 16-bit PCM）默认麦克风；设备打开/启动失败统一按无可用麦克风处理；前 300ms 取各 100ms 块 RMS 的最小值估计噪声下限（阈值 `clamp(噪声下限×3, 300, 1500)`），完成后才输出就绪标记；检测到人声后最多录 8s、句尾静音 700ms 自动停止（初始 5s 无声返回 `NO_SPEECH`），并裁剪首尾静音（保留 200ms 前后缓冲）以提高速度与准确率。录音循环每个约 20ms 轮次检查 `-FinishFlagPath` 指向的哨兵文件；`voice:finish` 创建哨兵后循环立即停止采集但保留已检测到的语音，继续正常裁剪与识别；若尚未检测到有效人声则返回 `NO_SPEECH` 而不调用模型。PCM 写入主进程用 `fs.mkdtempSync(%TEMP%/briefing-voice-<pid>-*)` 创建的一次性 WAV，随后调用随包 sherpa-onnx（`greedy_search`，2 线程）解析最后一行 JSON 文本；脚本在 `finally` 中按 `-LiteralPath` 删除 WAV，主进程在所有结束路径（成功/错误/取消/超时/子进程异常）删除整个临时目录（含哨兵）并同步兜底清理引擎目录中的 `briefing-voice-*` 条目；两处任一仍有残留时在 `close` 立即重试，并按 2s/4s/8s 有界退避重试（全部清理成功即停止）。启动时清理同前缀遗留：带 PID 前缀且所属进程已退出的立即清理、仍存活的 PID 跳过、旧式命名超过 24 小时清理；引擎目录启动时与每次会话结束时无条件清理（不存在活跃会话/单会话）。脚本为纯 ASCII（避免 Windows PowerShell 5.1 编码问题）；sherpa-onnx CLI 在 Windows 按 ANSI 解析 argv，脚本通过 `Push-Location` 到引擎目录并使用 `bin\`、`model\` 相对路径规避非 ASCII 引擎目录；非 ASCII WAV 先用 8.3 短路径，不可用时短时复制为引擎目录下 `briefing-voice-*.wav`（ASCII 名，`finally` 删除，主进程兜底清理）；录音前会预检该回退是否可行（目录短路径不可用且引擎目录不可写时，在开始录音前返回 `TEMP_PATH_UNSUPPORTED`）。
- 隐私与安全：识别完全在本机进行、不联网；不记录识别文本/原始 stderr（stderr 丢弃、日志只含不含内容的固定 `[voice]` 诊断文案），不把音频/文本发送给后端或 LLM；仅主进程持有临时目录路径，渲染进程只收到 `voice:state` 固定状态与最终文本。脚本与引擎放在真实文件系统 `resources/voice/`（PowerShell 与引擎无法读取 `app.asar` 内路径）。不新增渲染进程麦克风权限或 HTTP 请求/接口；`main.js` 在隐藏窗口、失焦隐藏、关闭到托盘、`before-quit`/`will-quit` 与冒烟退出前取消语音会话；语音取消中保留按钮焦点（`aria-disabled` 而非禁用丢焦）。
- 识别文本清洗后按码点截断到输入框 `maxlength=500`：拼接与容量逻辑由纯函数 `format.mergeVoiceTranscript` 实现（规范化已有文本尾随空白、恰好一个分隔空格、纯空白视为空、按码点精确计算剩余容量）；输入框已满时提示“输入框已达 500 字上限，语音内容未追加”且不修改输入框；部分截断提示“仅追加前 N 字”。如引擎结果附 `confidence` 且 `< 0.25` 仍填入但提示“识别置信度较低，请核对后添加”（sherpa-onnx 当前不输出 confidence）。`BRIEFING_DISABLE_VOICE=1` 可整体禁用。
- 测试：`voice-input.test.mjs` 覆盖清洗/解析/错误映射/取消/超时/防重入/日志脱敏/子进程环境白名单/就绪事件 `onReady`/一次性临时目录创建与成功/错误/取消/超时/首删失败重试/退避定时器重试与用尽有界/PID 感知与期限遗留清理/引擎目录回退 WAV 兜底清理/taskkill 进程树终止（含 pid/超时/异常回退）/`finish` 哨兵幂等与失败回退/真实 PowerShell 测试脚本端到端（仅 Windows，校验无残留临时目录）/`recognize.ps1` PowerShell AST 语法解析、纯 ASCII（含 `prepare-voice.ps1` 与 fixture）/本地引擎/无网络调用/LiteralPath 静态检查；`format.test.mjs` 覆盖正常/追加/部分截断/满 500 字/低置信度提示文案，以及 `mergeVoiceTranscript` 的尾随空白/纯空白/498+2 空格/emoji/499 边界；`ipc-handlers.test.mjs` 覆盖 `voice:start`/`voice:finish`/`voice:cancel` 统一包络、`notifyVoiceState('listening')` 推送与来源校验；`preload.test.mjs` 覆盖 `finishVoiceInput`、`onVoiceState` 订阅与键集合；`smoke-hook.cjs` 在 `happy`/`real/happy` 中通过 `BRIEFING_VOICE_SCRIPT` 指向 `test/fixtures/voice-ok.ps1`（输出就绪标记、等待结束哨兵后输出结果 JSON）走通“点击麦克风 → 准备态 → 收到 `voice:state` 后进入聆听态 → **再次点击麦克风结束录音并识别** → 文本填入输入框且不自动创建待办 → 截图 `12-voice-input.png` → 明确取消按钮丢弃且不写入 → 偏好弹窗取消在途语音且不写入 → Esc 取消并保留按钮焦点 → 输入框满 500 字明确提示未追加”；`states`/`backend-down` 与打包冒烟设置 `BRIEFING_DISABLE_VOICE=1`（打包冒烟/`verifyBundledLayout` 校验 `resources/voice/recognize.ps1`、引擎/模型 5 个文件、许可文件与 `THIRD-PARTY-NOTICES.txt` 存在）。

## 测试

```powershell
cd desktop
npm.cmd test                     # Node 单测，不需要 Electron 二进制或 Java 后端
npm.cmd run test:smoke:mock      # Electron 端到端冒烟（内置模拟后端，不需要 Java）
npm.cmd run test:smoke           # Electron + 真实 Java 后端；jar 不存在时打印 SMOKE_SKIPPED 并退出 0
npm.cmd run test:smoke:packaged  # 打包产物 dist/win-unpacked 端到端冒烟（需先打包）
```

- `npm test`（当前 245 项）覆盖：外链白名单（`url-policy`）、API 客户端请求头/无 `Origin`/包络与错误（本地 http 测试 server）、
  `test/autostart.test.mjs`（打包/开发期登录项参数、Windows `launchItems` 状态匹配与错误回退；开发模式 `launchItems.args` 为空时仍能识别并关闭）、
  `test/preferences.test.mjs`（本地偏好文件、话题过滤、点击记录字段与输入校验、版本校验、emoji 安全截断、点击日志轮转、`click_personalization` 默认/保存/非法值、关闭时不记录点击、点击统计/清空幂等/不删除偏好、恢复默认话题）与内容偏好/点击 IPC 通道、
  `test/llm-config.test.mjs`（常量/回环规则表驱动与 Java 一致/URL 协议/userinfo/query/fragment/控制字符/超长/model/timeout/API Key 校验、环境变量 > 设置页 > 默认来源与非法 env 忽略、Key 优先级 `BRIEFING_LLM_API_KEY` > `DEEPSEEK_API_KEY` > 已保存、`buildChildLlmEnv` 删除语义与错误文案不含值、`resolveEffectiveOffline` 优先级与环境变量语义）、
  `test/ai-settings.test.mjs`（`settings.json` 默认/读写/原子写/损坏与未知版本回退/未知字段拒绝、`offline` 运行模式持久化与旧文件缺省兼容；假 `safeStorage` 加密保存/替换/清除/不可用/加密抛错/损坏密文无法解密/密钥文件头与临时文件仅密文/错误与日志不含明文 Key）、
  `test/llm-connection-tester.test.mjs`（本机 mock HTTP：请求方法/路径/Authorization/合成 ping 体/`stream:false`、200 兼容结构、401/403/404/429/5xx、其它非 2xx、超时、连接拒绝、TLS 失败、非法 JSON/结构、3xx 不跟随、响应超限、Abort 取消、错误/结果不泄露 Key/响应体/异常原文）、
  `test/settings-service.test.mjs`（聚合视图脱敏与默认/环境变量覆盖来源、`BRIEFING_LLM_ENABLED` Spring 布尔别名与非法 env 警告、环境变量覆盖时测试连接按生效 Base URL/模型/超时请求、离线保存写入偏好/settings/密文且全目录无明文 Key、在线托管保存后强制重启（`retry({force:true})`）并在重启时注入新配置/重复保存不重启、运行模式切换强制重启且重复保存不重启、环境变量 `BRIEFING_OFFLINE` 优先于设置页模式且不触发重启、模式切换生成中阻止/竞态不重启/外部后端提示/严格入参、实际生效模式与待重启视图（`pendingRestart`，按 `launchInfo.offline` 记录实际启动模式）/竞态或重启失败后再次保存重试重启/LLM 已生效指纹仅在就绪后提升（spawn 失败或生成竞态后再次保存相同 AI 配置仍重试）/外部后端不跟踪 pending 且模式切换后重复保存为 unchanged、重启失败/停止后切回原模式与仅改偏好/相同配置均强制重启并显示 `backendStopped`/`pendingRestart`/`effectiveKnown=false`（成功后清除且重复保存 unchanged）、retry 异常路径、初始未就绪与后端停止状态区分/ready 清除、外部后端不纳入停止跟踪、离线生成中仅保存 AI 不被阻止、环境变量强制离线提示/外部后端+离线保持离线优先提示、重启失败保留设置并提示、外部/离线 apply 状态、生成中阻止 AI 保存但内容偏好仍保存、重启前二次生成检查、严格入参校验失败不写文件、safeStorage 不可用/加密失败/设置保存失败返回结构化 partial 结果且非敏感字段仍保存、损坏密文+环境变量兜底/重输恢复、查看视图/草稿 Key 测试连接/回退已保存 Key 的解密次数、清空点击历史幂等、测试连接超时/校验拦截/单飞取消/面板状态校验）、
  `test/format.test.mjs` 新增设置页纯函数（Base URL 回环规则表驱动与主进程一致、模型/超时/Key 校验文案、端点预览、点击统计/字节/Key 状态/覆盖提示文案、离线提示文案精简并按默认/环境变量/外部后端/待重启/后端停止状态区分，外部后端返回空串不误报、后端停止提示“本地服务未运行”）、
  `test/ui.test.mjs` 设置面板入口/模态无障碍/去重确认/主卡片精简（无 kicker/重复副标题/装饰英文）/运行模式分区与后端停止/外部后端提示/保存载荷含 `mode`/仅环境变量覆盖时来源提示/样式 tokens/对比度/最小字号/`prefers-reduced-motion`/无 `innerHTML` 静态检查、`test/backend-manager.test.mjs` 新增 `llmEnvProvider` 注入/删除 Key/launchInfo 不含 Key/provider 异常降级、`offlineProvider` 每次启动/重试动态解析 `BRIEFING_OFFLINE` 与异常回退、`test/ipc-handlers.test.mjs`/`preload.test.mjs` 新增设置通道包络/来源校验/缺失服务/异常脱敏/键白名单/订阅/主进程静态检查（含托盘“设置…”、失焦隐藏暂停、safeStorage、禁止明文降级、NSIS 桌面快捷方式、有效离线模式解析与 `offlineProvider`、仅 `failed`/`stopped` 调用 `markBackendStopped` 而 `starting` 不误伤）、
  到期提醒接口 `GET /api/todos/reminders/due`（带 token/无 Origin）与 `POST /api/todos/{id}/reminder-ack`（校验 ID、无 body、404 包络）、
  语音键入（`voice-input.test.mjs`：文本清洗/按码点截断/引擎 JSON 解析与错误映射/就绪事件 `onReady`/一次性临时目录创建与成功/错误/取消/超时/首删失败重试/退避定时器重试与用尽有界/PID 感知与期限遗留清理/引擎目录回退 WAV 兜底清理/taskkill `/T /F` 进程树终止与回退/取消/超时/防重入/日志与 stderr 脱敏/子进程环境白名单/真实 PowerShell 测试脚本端到端（仅 Windows）/`recognize.ps1` AST 语法解析、纯 ASCII（含 `prepare-voice.ps1` 与 fixture）、本地 sherpa-onnx 引擎、LiteralPath 且无网络调用；`format.test.mjs` 覆盖正常/追加/截断/满 500 字/低置信度提示文案与 `mergeVoiceTranscript` 拼接/容量边界；`ipc-handlers.test.mjs` 覆盖 `notifyVoiceState('listening')` 推送；`preload.test.mjs` 覆盖 `onVoiceState` 订阅）、
  界面设计静态检查（本地 WOFF2 `@font-face`/`font-display: swap`/`unicode-range`/许可文件/无远程 URL/无字体 npm 依赖、
  Anthropic editorial tokens 与字体角色/语义色/暗色 tokens/无渐变旧配色/`focus-visible`/`prefers-reduced-motion`、`main.js` 窗口背景跟随系统亮暗与 `roundedCorners: true`）、
  `test/ui.test.mjs`（亮/暗主题按钮与禁用态对比度计算 ≥ 4.5:1、摘要无行数截断、小标签字号 ≥ 11px、未使用 italic 字体已清理）、
  `test/holiday.test.mjs`（北京时间日期换算、元旦/春节/圣诞节前后 3 天窗口与跨年衔接、2020–2050 春节日期表、节日色板与 `holiday.css` 一致、亮/暗主题文字/按钮/徽标对比度 ≥ 4.5:1、半透明卡片与纯 CSS/SVG 无外部资源、脚本加载顺序与主进程窗口底色/零点同步静态检查）、
  主进程静态安全与集成检查（ReminderManager 创建/仅 ready 启动/退出与 `app.exit` 停止、`BRIEFING_DISABLE_REMINDERS`、
  `BRIEFING_REMINDER_POLL_MS` 默认 20s、`showTodoReminder` 到期/即将到期标题与 `Asia/Shanghai` 格式化、通知配置不含令牌、
  ReminderManager 固定安全日志且不读取 LLM key、限时待办 UI 静态元素）、
  待办 IPC 校验（`due_at` 严格 `YYYY-MM-DDTHH:mm:ss(.fraction)?+08:00` 或 null、`due_date`+`due_at` 不得同时提交、未知字段拒绝）、
  ReminderManager 单测（通知后 ack、notify 假值/抛错不 ack 并下轮重试、ack 失败容错、API 错误静默、防重入、start 立即轮询、stop 清理、默认 20s）、
  后端管理器令牌/启动/超时/退出/重试（注入假进程与默认注入的 `checkPort`）、离线/在线开关解析（默认离线、仅 `BRIEFING_OFFLINE=false` 在线）与子进程环境传递、`BRIEFING_LLM_PROMPT_PATH` 传递与显式 env 优先级、启动诊断信息不含令牌、端口占用预检与 stdout/stderr 端口错误映射、
  健康检查归属确认（仅公开 `/api/health` 成功但受保护探测失败不算就绪、子进程退出不算就绪）、
  日志行缓冲脱敏（含 `(x86)`/空格/逗号/分号路径、编码 URI、POSIX 路径、已知路径优先替换、JVM 警告丢弃）、
  exit 后 close 前尾部输出仍写入并在 close/stop/启动失败时 flush 清理、`app:openLogs` IPC 与来源校验、
  晚报待办提醒纯函数（晚报未完成数/全部完成/非晚报/待办未加载或失败隐藏）、
  限时待办时间纯函数（`datetime-local` ↔ `+08:00` API 转换、编辑预填、非法输入、旧 `due_date` 回退、`reminder_at` 跨日显示、`Asia/Shanghai` 字面量不随系统时区漂移）、
  运行时路径解析（`lib/runtime-paths.js`：开发期/bundled 路径、JRE 存在才启用、显式 env 优先、空白值回退）、
  preload 暴露面（vm 沙箱执行）、全部 `contract/fixtures/briefing-latest.*.json` 的展示状态与 AQI/天气格式化规则。
- `npm run test:smoke:mock` 依次运行：`happy`（渲染、桥接、外链拒绝、长摘要完整显示不被行数截断、语音键入聆听/填入且不自动创建、打开设置面板取消语音、满 500 字提示未追加、**设置页全流程**：打开加载默认配置/数据目录/点击统计/无横向溢出、清空点击历史需确认且取消不改动、空选话题拒绝保存、恢复默认话题确认取消、保存话题+关闭点击个性化后不再记录点击、非法 Base URL 行内拦截、测试连接到主进程内启动的本地 mock LLM（仅合成 `ping` 请求、成功/401 脱敏、Key 显隐）、离线保存 AI 配置写入 settings/密文且退出后全量扫描无明文测试 Key、重开不回显 Key、清除 Key 确认+保存删除密文、待办增删改与持久化、409、刷新与轮询；
  限时待办用例覆盖过去截止本地校验并聚焦、创建 `2030-01-01T09:00` 提交 `due_at`（+08:00）并显示“截止/提醒”、编辑预填当前截止并清空保存 `due_at: null`、删除清理；
  模拟后端支持 `due_at`/`reminder_at` 与提醒查询/ack 接口，但冒烟环境设置 `BRIEFING_DISABLE_REMINDERS=1` 不触发提醒轮询/真实系统通知；宿主 `BRIEFING_LLM_*`/`DEEPSEEK_API_KEY`/`BRIEFING_OFFLINE` 会被清理以保证设置页默认值确定，冒烟结束后对临时数据目录全量扫描假 Key 明文零命中）、
  `states`（用契约 fixture 切换 stale/running/evening/manual/empty/first-failed/generating 状态并校验文案；
  空状态 kicker 保留英文主标签 + 中文 `<span>` 结构；
  evening 预置 2 条待办断言“今日还有 1 项未完成”，勾选完成后变为“今日待办已全部完成”，晨报/手动刷新隐藏提醒）、
  `backend-down`（无后端时的降级界面、“重试”与“查看日志”、日志文件创建且冒烟下不拉起外部编辑器）。
  设置 `BRIEFING_SMOKE_SCREENSHOT_DIR=<目录>` 可保存各状态截图（含 happy 首屏 `00-happy-initial.png`、限时待办列表/编辑 `10-timed-todo-list.png`/`11-timed-todo-edit.png`、语音键入 `12-voice-input.png`、设置面板 `13-settings-panel.png`、
  stale/evening/empty/first-failed/generating 等状态及 `09-backend-down.png`）。
- `npm run test:smoke` 以临时数据目录与随机端口启动 Electron → 托管 Java 后端，依次运行：
  `real/happy`（默认离线：完整 UI/待办/语音/设置页离线流程与退出后数据目录 Key 扫描）与
  `real/online-settings`（默认离线启动 + 调度器关闭 + 本地 mock 天气/RSS/LLM：初始断言离线不采集/不调用 LLM 且设置页显示离线提示 → 在设置页打开“在线模式”并填写 mock Base URL/模型/Key 保存 → 托管重启 Java 并注入 `BRIEFING_OFFLINE=false` → 重新打开设置断言在线模式生效/离线提示消失/`settings.json` 持久化 `offline=false` → 手动刷新 → 真实 Java 后端使用设置页保存的模型与 Key 调通 mock LLM 并生成简报 → 断言默认 6 个新闻源均被请求且 2 个备选源默认不抓取、新来源名展示、启动诊断/数据目录无明文 Key）。
  模拟模式下可用 `node test/run-smoke.cjs --mock --scenario=happy|states|backend-down` 单独运行某个场景；真实模式可用 `--scenario=online-settings` 单独运行在线设置页集成场景。
  真实模式默认宽松校验首屏内容（允许后端启动即补跑），但要求手动刷新成功；
  `BRIEFING_SMOKE_ALLOW_REFRESH_FAILURE=1` 可放宽刷新成功断言，`BRIEFING_SMOKE_STRICT=1` 让缺少 jar 时以退出码 2 结束。
  失败时保留临时目录（含 `result.json`、失败截图、`data/logs/server.log`）便于排查。
- `npm run test:smoke:packaged` 启动 `dist/win-unpacked/AI-Briefing.exe` 前会清空宿主环境中的所有 `BRIEFING_*` 变量
  （以及 `DEEPSEEK_API_KEY`、`ELECTRON_RUN_AS_NODE`），再只设置测试显式需要的值（并显式设置 `BRIEFING_DISABLE_REMINDERS=1` 禁用桌面提醒轮询，
  以及 `BRIEFING_SCHEDULER_ENABLED=false`
  关闭调度器/补跑，避免时间依赖与外网采集），依次运行三个场景：
  `happy`（临时数据目录 + 随机端口，复用构建进 asar 的 `test/smoke-hook.cjs` 验证首屏/待办/刷新，断言实际启动的是
  `resources\jre\bin\java.exe` + `resources\server\...jar` + `resources\data\fixtures` + `resources\prompts\morning.txt`、
  `resources\voice\recognize.ps1` + 随包 sherpa-onnx 引擎/模型 5 个文件、cwd 为 `resources`，并检查临时目录生成 `data.db`（含业务表）、`logs/server.log`、`run-*.jsonl`、设置页流程（含 `settings.json`/密文写入与清除）及退出后本次启动的进程树无残留
  （按根 PID 追踪后代进程，不会把同时运行的其它 AI-Briefing 实例误判为残留），退出后全量扫描临时数据目录确认假 Key 明文零命中）；
  `packaged-env`（`BRIEFING_OFFLINE=false` 启动，断言传给子进程的 `offline=false` 且 `BRIEFING_LLM_PROMPT_PATH`
  指向打包内置 prompt，然后立即退出）；`packaged-prompt`（传入相对 `BRIEFING_LLM_PROMPT_PATH`，断言 runtimeInfo、
  launchInfo 与子进程 env 三处均为 `path.resolve()` 后的同一个绝对路径，不会按 Java 子进程 cwd 二次解析）。
  可用 `BRIEFING_PACKAGED_DIR` 指向安装后的目录复测。

## Windows 打包（8.5）

### 前提

- Windows x64；Node.js ≥ 22.12（实测 Node 24.18，`npm.cmd install` 安装 `electron@45.8.2` 与 `electron-builder@26.18.0`）。
- JDK 21+ 且包含 `jlink`（实测 Amazon Corretto 26；脚本优先 `JAVA_HOME\bin\jlink.exe`，否则 PATH 中的 `jlink`）。
- Maven（构建 `server/` jar；默认命令 `mvn`，可用 `$env:MAVEN_CMD` 指向 `mvn.cmd`）。
- 首次打包需联网下载 Electron、NSIS 等二进制以及固定版本的本地语音引擎/中文模型（`scripts/prepare-voice.ps1` 自动下载并按 SHA-256 校验，约 78.8 MiB，缓存在 `desktop/build/voice/`）；产物不提交 git（`dist/`、`desktop/build/jre/`、`desktop/build/voice/` 已在 `.gitignore` 忽略）。

### 命令

```powershell
cd desktop
$env:MAVEN_CMD = 'C:\path\to\mvn.cmd'   # 可选；默认使用 PATH 中的 mvn
npm.cmd install
npm.cmd run package:win   # Maven 构建 server jar -> jlink 生成 JRE -> 下载/校验语音资源 -> electron-builder NSIS + win-unpacked
npm.cmd run package:dir   # 只生成 dist/win-unpacked（不生成 NSIS 安装包）
npm.cmd run generate:jre  # 可选：仅重建 desktop/build/jre
npm.cmd run prepare:voice # 可选：仅下载/校验本地语音引擎与中文模型到 build/voice（打包时自动调用）
npm.cmd run test:smoke:packaged
```

- 不需要重新构建后端 jar 时可传 `-SkipServerBuild`，已有 `build/jre` 时可传 `-SkipJre`：
  `npm.cmd run package:win -- -SkipServerBuild -SkipJre`（脚本不会硬编码本机 Node 路径，使用 PATH 中的 `npx`；
  因此请通过 npm script 运行，或自行把 Node 加入 PATH）。
- 脚本设置 `CSC_IDENTITY_AUTO_DISCOVERY=false`、`--publish never`，不做代码签名。若 GitHub 下载 Electron/NSIS 二进制失败
  （`ECONNRESET` 等），可设置镜像后重试：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
npm.cmd run package:win
```

### 产物与布局

- `dist/AI-Briefing-Setup-0.3.0.exe`：NSIS 安装包（x64，非一键安装、可选安装目录、创建桌面与开始菜单快捷方式；
  实测约 233.4 MiB；`dist/win-unpacked` 约 488.3 MiB，其中 `resources/voice` 约 78.8 MiB）。
- `dist/win-unpacked/AI-Briefing.exe`：免安装目录版（exe 名 `AI-Briefing.exe`，窗口/产品名为 AI Briefing）。
- 打包后 `resources/` 布局（`app.asar` 仅包含 `main.js`、`preload.js`、`lib/`、`renderer/`、`assets/`、`package.json` 与
  `test/smoke-hook.cjs`，不包含 node_modules 源码或其它测试）：

```text
resources/
  app.asar
  server/briefing-server-0.1.0.jar
  data/fixtures/briefing-latest.json (+ README.md)
  prompts/morning.txt
  voice/recognize.ps1
  voice/bin/sherpa-onnx-offline.exe
  voice/bin/onnxruntime.dll
  voice/bin/onnxruntime_providers_shared.dll
  voice/model/model.int8.onnx
  voice/model/tokens.txt
  third-party/sherpa-onnx-LICENSE.txt
  third-party/onnxruntime-LICENSE.txt
  THIRD-PARTY-NOTICES.txt
  jre/bin/java.exe (+ 精简运行时，约 63 MB)
```

### 打包运行时路径

`main.js` 通过 `lib/runtime-paths.js` 解析路径（`app.isPackaged` 区分开发/打包），优先级为 **显式环境变量 > bundled > 开发期仓库路径**：

| 资源 | 显式 env | 打包默认（`process.resourcesPath` 下） | 开发默认 |
|---|---|---|---|
| 语音脚本 | `BRIEFING_VOICE_SCRIPT`（仅未打包开发/冒烟生效；打包产物忽略） | `voice\recognize.ps1` | `desktop\lib\voice\recognize.ps1` |
| 语音引擎目录 | `BRIEFING_VOICE_ENGINE_DIR`（仅未打包开发/冒烟生效；打包产物忽略） | `voice`（含 `bin/`、`model/`） | `desktop\build\voice`（`npm run prepare:voice` 生成） |
| 后端 jar | `BRIEFING_SERVER_JAR` | `server\briefing-server-0.1.0.jar` | `..\server\target\briefing-server-0.1.0.jar` |
| fixtures | `BRIEFING_FIXTURES_DIR` | `data\fixtures` | `..\data\fixtures` |
| LLM prompt | `BRIEFING_LLM_PROMPT_PATH` | `prompts\morning.txt` | `..\prompts\morning.txt` |
| Java | `BRIEFING_JAVA` | `jre\bin\java.exe`（文件存在时；缺失则回退 PATH 的 `java`） | `java` |
| 子进程 cwd | — | `process.resourcesPath`（绝不指向 `app.asar`） | 仓库根 |

- 主进程把 `runtime-paths.js` 解析后的绝对 prompt 路径通过 `promptPath` 选项传给 `BackendManager`，后者直接将其作为
  `BRIEFING_LLM_PROMPT_PATH` 交给 Java 子进程（不再读取原始环境变量二次解析，避免相对路径按 Java cwd 解析不一致；
  `promptPath` 为空时不设置该变量并清除继承值）。显式相对/绝对 `BRIEFING_LLM_PROMPT_PATH` 的优先级与 `path.resolve()`
  统一由 `runtime-paths.js` 负责，`getRuntimeInfo`、`getLastLaunchInfo` 与子进程 env 使用同一个绝对路径。
  其它 `BRIEFING_LLM_*`（API key/base URL/model 等）继续通过继承环境传递。
- 数据目录仍默认 `%APPDATA%\briefing-card`（可由 `BRIEFING_DATA_DIR` 覆盖）；离线/在线开关（`BRIEFING_OFFLINE`）、令牌、无 `Origin`、
  日志脱敏、`openLogs`、外链白名单、窗口/托盘等行为与开发期一致。

### JRE 与图标

- `scripts/build-jre.ps1` 使用 `jlink` 生成 `desktop/build/jre`，模块包括：
  `java.base, java.sql, java.naming, java.management, java.instrument, java.logging, java.xml, java.desktop, java.net.http,
  java.security.jgss, java.security.sasl, jdk.unsupported, jdk.crypto.ec, jdk.zipfs, jdk.localedata, jdk.charsets, jdk.naming.dns`
  （`java.security.jgss` 为 Tomcat realm 所需，已用精简 JRE 实测启动 Spring Boot + SQLite + Flyway + 离线手动刷新）。
  脚本在 JDK 26 使用 `--compress=zip-6`（约 63 MB），若旧 JDK 不支持则自动回退无压缩。打包后若 `resources\jre\bin\java.exe`
  缺失，运行时自动回退到系统 PATH 的 `java`。
- `scripts/generate-ico.ps1` 由 `assets/icon.png` 生成 `assets/icon.ico`（16/24/32/48/64/128 为 32 位 BMP 条目，256 为 PNG 条目），
  `win.icon` 指向该文件；electron-builder 使用 `assets/` 作为构建资源目录。

### 安装包与无签名说明

- `nsis` 配置：`oneClick: false`、`perMachine: false`、`allowToChangeInstallationDirectory: true`、
  `createDesktopShortcut: "always"`（安装/升级时始终在用户桌面创建 `AI Briefing` 快捷方式，即使旧快捷方式被手动删除也会重建）、
  `createStartMenuShortcut: true`（开始菜单 `AI Briefing` 快捷方式）、`shortcutName: "AI Briefing"`、`runAfterFinish: true`。
  可用安装包静默安装到临时目录验证（`AI-Briefing-Setup-0.3.0.exe /S /D=<目录>`，卸载执行安装目录下 `Uninstall AI-Briefing.exe /S`），
  测试时如需验证桌面快捷方式请在测试后自行清理（或使用独立 Windows 用户/测试机），避免污染真实桌面/开始菜单。
- 未配置代码签名证书（`CSC_IDENTITY_AUTO_DISCOVERY=false` 跳过签名）；Windows 可能对未签名安装包/程序显示 SmartScreen 提示。
- 打包后应用内部仍调用 `app.setName('briefing-card')` 与 `app.setAppUserModelId('com.aibriefing.briefingcard')`（与 `build.appId` 一致），
  默认数据目录仍为 `%APPDATA%\briefing-card`。

## 关键设计

- **后端不可用不白屏**：窗口立即加载，先显示“正在启动本地服务…”，再由主进程轮询就绪；
  超时/端口占用/进程退出/连接失败时显示“后端不可用”面板，并提供“重试”与“查看日志”按钮：
  - “重试”调用 `app:retryBackend` 重启子进程并重新生成令牌；
  - “查看日志”调用 `app:openLogs`，主进程只打开固定路径 `<DATA_DIR>/logs/server.log`（不存在时创建空文件/非敏感提示，
    再用 `shell.openPath` 打开；失败返回 `{ok:false,error:{code:'LOG_OPEN_FAILED',message:'无法打开日志文件'}}`；
    `BRIEFING_SMOKE_TEST=1` 时只确保文件存在并返回成功，不拉起外部编辑器），渲染进程拿不到任意路径。
- **端口占用诊断与就绪归属确认**：
  - 托管模式 spawn 前用 `node:net` 在 `127.0.0.1` 上预检端口；若被占用则不 spawn，直接 failed：
    `端口 <port> 已被占用，请关闭占用该端口的程序，或通过 BRIEFING_PORT 换一个端口`；外部模式不预检；
  - 仍捕获子进程 stdout/stderr（有限内存缓冲；Spring Boot 默认把启动失败日志写到 stdout，Tomcat/JVM 也可能写 stderr），
    识别 `Port ... was already in use`、`Address already in use`、`Web server failed to start`、`PortInUseException` 等，
    退出时同样映射为上述提示（即使输出晚于 exit 事件到达）；其它退出仍保留“退出码/信号”提示；
  - 就绪检查除公开 `/api/health` 外，还使用本次启动的令牌请求 `GET /api/todos` 并校验返回为数组；
    并且只有本次启动的子进程仍存活时才进入 ready，避免把占用端口的其它服务误判为就绪。
- **日志脱敏与生命周期**：子进程 stdout/stderr 按行缓冲写入 `<DATA_DIR>/logs/server.log`（UTF-8 跨 chunk 安全）。
  写入前先按 `dataDir`/`serverJar`/`fixturesDir`/日志路径等已知路径整段替换，再以起点查找 + 边界扫描替换完整路径段：
  - Windows 盘符绝对路径（支持空格、`(x86)` 等括号、逗号/分号，如 `C:\Program Files (x86)\AI Briefing\server.jar` 整段变为 `<path>`）；
  - `file:` / `jar:file:` / `jar:nested:` 中的本地路径（含 `%20` 编码与嵌套 `!` 后缀）与 UNC 路径；
  - 常见本机 POSIX 根目录（`/home`、`/Users`、`/tmp`、`/var`、`/opt`、`/etc`、`/usr` 等）下的绝对路径；
  - 丢弃包含 `restricted method` / `native-access` 的 JVM 警告行；
  - `/api/...` 接口路径、`http(s)://` URL（含查询串）、日期、版本号与普通 Java 栈不受影响；令牌不会写入日志。
  - `exit` 事件只做状态判定与端口冲突映射，不立即关闭日志；`close` 事件（stdio 全部结束）时 flush 剩余行缓冲、关闭日志流并清理诊断缓存，
    因此退出后到达的管道尾部输出仍会进入 `server.log`。显式 `stop()`、spawn `error`、启动失败/超时会立即清理；另有 1s 兜底定时器防止 `close` 缺失时泄漏。
- **统一 IPC 返回**：`{ ok: true, data }` 或 `{ ok: false, error: { code, message } }`；主进程校验待办入参、
  ID、外链协议与设置入参，并只信任主窗口 `webContents` 的调用。`window.briefing` 方法：`getLatestBriefing`、`refresh`、`getJob`、
  `listTodos`、`createTodo`、`updateTodo`、`deleteTodo`、`openExternal`、`notifyReady`、`getBackendStatus`、`retryBackend`、
  `openLogs`、`hideWindow`、`getPreferences`、`savePreferences`、`recordNewsClick`、`startVoiceInput`、`cancelVoiceInput`、
  `getSettings`、`saveSettings`、`testAiConnection`、`clearClickHistory`、`setSettingsPanelOpen`、`onBackendStatus`、`onWindowShown`、
  `onVoiceState`、`onOpenSettings`、`onCloseSettings`（共 28 个，键集合由单测/冒烟冻结校验）。
- **渲染安全**：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；CSP 禁止联网与内联脚本；
  所有后端文本用 `textContent`/文本节点渲染，无 `innerHTML`；外链点击经 `window.briefing.openExternal` 由主进程再次校验。
- **状态机**：正常/旧快照（`is_stale`）/刷新中（有快照且 `last_attempt` 为 `queued`/`running`）/暂无/首次失败/生成中；
  后端已有进行中任务时自动每 1.8s 静默轮询 `latest`，完成后自动恢复。
- **晚报待办提醒（本地模板）**：仅当最新简报 `slot === 'evening'` 且待办已成功加载时，在 hero 卡片内显示提醒：
  未完成数 N > 0 显示“今日还有 N 项未完成”，N = 0 显示“今日待办已全部完成”；非晚报、待办尚未加载完成或加载失败时隐藏。
  纯计算位于 `renderer/format.js` 的 `eveningTodoReminder()`；新增/勾选/编辑/删除待办、切换 latest、重载 todos 后都会刷新，文本只通过 `textContent` 写入。
  提醒不来自简报 payload，也不调用模型。
- **手动刷新**：`generate` 成功后每 400ms 轮询 `/api/briefing/jobs/{id}`（上限 90s，避免在线模式下排队 + 两次 LLM 尝试各约 20s 时前端过早超时）；成功或失败后重新加载
  `latest` 与 `todos`，成功时调用 `app:notifyReady`（标题“简报已更新”，点击通知显示窗口）；409 显示冲突提示并重新加载/自动轮询。

## 已知边界

- 语音键入依赖可用麦克风与本机 CPU：本地 sherpa-onnx 中文模型在 2 线程下识别 1–3 秒语音的引擎耗时约 0.1–0.5s，但每次会话都需要新启动 PowerShell 并创建 recognizer（本机实测创建约 2.7s），含录音与加载的单次总耗时约 3–7s（依机器性能/杀毒扫描/首次加载而定；最长录音 8s + 初始静音等待 5s，主进程硬超时 20s）；安静环境噪声过低时偶发短促噪声可能被判为人声并返回无意义文本，识别结果仍需用户确认后才保存。缺少模型文件/引擎/麦克风/无语音/超时/失败时给出固定中文提示并回退手动输入，不影响其它功能。该功能只做“语音→文本填入输入框”，不解析截止时间、不自动保存。sherpa-onnx CLI 在 Windows 只接受 ANSI 路径：引擎目录/临时 WAV 包含中文等非 ASCII 字符时脚本会改用引擎目录相对路径、8.3 短路径或一次性 ASCII 临时副本（`finally` 删除，主进程会话结束/启动时兜底清理）；若临时目录非 ASCII、8.3 短路径不可用且引擎目录不可写（例如安装到只读的 `Program Files`），会提前返回 `VOICE_TEMP_PATH_UNSUPPORTED` 并提示改用手动输入或安装到用户目录；正常 ASCII 路径下不会在引擎目录写文件。
- 识别脚本在设备打开并完成 300ms 噪声校准后输出就绪标记，主进程收到后通过 `voice:state` 推送 `{state:'listening'}` 让界面从“正在准备麦克风…”切换为“正在聆听，请说话…”；该推送只含固定字符串，不包含识别文本或路径。`voice:state` 只在开始检测人声时发送一次，会话结束后界面通过 `voice:start` 的统一返回包络恢复，不额外推送 idle 状态。
- Electron 45 不再在 `npm install` 时自动下载二进制（首次运行时懒下载）；失败时按上方镜像命令手动安装。
- 托盘左键切换依赖窗口失焦事件与点击事件的先后顺序（250ms 保护窗口）；在极端缓慢的输入设备上行为可能表现为“总是显示”。
- 通知在未安装开始菜单快捷方式的开发环境可能被 Windows 静默丢弃（`Notification.isSupported()` 为 true 但系统不展示），
  不影响 IPC 返回与业务闭环。
- Newsreader / Instrument Sans / IBM Plex Mono 仅包含 latin 子集，不含中日韩字形；中文标题/正文/标签按 `style.css` 的字体栈回退到系统 CJK 字体
  （本机为 Noto Serif SC / Noto Sans SC；缺失时回退宋体/微软雅黑），拉丁字母、数字与符号仍使用三套自托管字体。
- Electron 45 已将同步 `safeStorage.isEncryptionAvailable/encryptString/decryptString` 标记为 deprecated（推荐异步 API），当前实现仍使用同步接口以保持主进程 `getChildLlmEnv` 的同步注入与现有注入式测试兼容，运行时会输出弃用警告；后续升级 Electron 前需迁移到异步 `safeStorage` API（或用可缓存密文/异步启动流程替代），本期不阻塞。
- 设置页 API Key 经 Electron `safeStorage`（Windows DPAPI）加密，密文绑定当前 Windows 用户；把数据目录复制到其它用户/机器后无法解密（按 `undecryptable` 提示重新输入，不自动删除，也不回退明文）。`safeStorage` 不可用时（极少数无 DPAPI 环境）拒绝保存 Key，可改用环境变量或仅用输入框值测试连接；环境变量 Key 会进入 Java 子进程环境，同一 Windows 用户下具有调试权限的进程理论上可读取该环境边界与既有模型一致。Key 保存/替换/清除后，在线+托管模式会重启后端使新环境变量生效；离线模式仅保存并提示在设置页开启在线模式并保存后生效。运行模式开关仅数值化控制本地 Java 子进程的 `BRIEFING_OFFLINE`，不改变令牌/无 Origin 安全边界；端口、数据目录、代理等启动期参数仍只能通过环境变量并重启整个应用修改。测试连接会访问用户填写的 Base URL（需网络），失败不改变已保存设置；测试连接不做 DNS 解析的回环策略与后端一致，不跟随重定向。
