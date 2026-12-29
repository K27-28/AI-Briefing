# AI 简报桌面端（Electron）

AI-Briefing 的 Windows 桌面卡片：无边框、置顶、跳过任务栏，默认停靠在主屏工作区右下角；
失焦自动隐藏到托盘。渲染进程不直接联网、不接触令牌，所有后端调用经 preload → IPC → 主进程
原生 `http` 客户端转发给本地 Java 服务。

## 快速开始

```powershell
cd desktop
npm.cmd install      # 首次会安装 Electron 45.8.2
npm.cmd start        # 启动桌面端（会自动启动 Java 后端）
```

首次需要 `server/target/briefing-server-0.1.0.jar` 已构建（或通过 `BRIEFING_SERVER_JAR` 指定）。
若 Electron 45 首次懒下载二进制失败，可设置镜像后重试：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
node node_modules/electron/install.js
```

## 目录

| 路径 | 说明 |
|---|---|
| `main.js` | 主进程入口：数据目录/AppUserModelId、窗口、托盘、通知、后端托管与 IPC 注册 |
| `preload.js` | `contextBridge` 暴露有限的 `window.briefing` API（不暴露 `ipcRenderer`/令牌/路径） |
| `lib/api-client.js` | 原生 `http` 客户端：`X-Briefing-Token`、无 `Origin`、统一包络解析、错误归一化 |
| `lib/backend-manager.js` | 生成 64 位 hex 令牌、启动 Java 子进程、轮询 `/api/health`、超时/退出/重试 |
| `lib/ipc-handlers.js` | IPC 通道、入参校验、外链策略调用、通知文案、来源校验（与 Electron 解耦便于单测） |
| `lib/url-policy.js` | 外链协议白名单（仅 `http:`/`https:`） |
| `renderer/` | 原生 HTML/CSS/JS 界面（无框架）；`format.js` 为可单测的纯展示逻辑 |
| `assets/` | `tray.png`（16×16）、`tray@2x.png`（32×32）、`icon.png`（256×256），由 `scripts/generate-icons.ps1` 生成 |
| `test/` | Node 单测（`*.test.mjs`）、模拟后端、冒烟钩子与启动器 |

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `BRIEFING_DATA_DIR` | `%APPDATA%\briefing-card` | 应用数据目录（同时设为 Electron `userData` 并传给后端） |
| `BRIEFING_SERVER_JAR` | `..\server\target\briefing-server-0.1.0.jar` | Java 后端 jar |
| `BRIEFING_FIXTURES_DIR` | `..\data\fixtures` | 传给后端的离线演示 fixture 目录 |
| `BRIEFING_PORT` | `18080` | 本地后端端口 |
| `BRIEFING_STARTUP_TIMEOUT_MS` | `30000` | 等待 `/api/health` 就绪的超时 |
| `BRIEFING_EXTERNAL_SERVER=1` | 未设置 | 不启动 Java；令牌取 `BRIEFING_LOCAL_TOKEN`（64 位 hex）、端口取 `BRIEFING_PORT` |
| `BRIEFING_JAVA` | `java` | Java 可执行文件 |
| `BRIEFING_KEEP_OPEN=1` | 未设置 | 开发用：关闭“失焦隐藏” |
| `BRIEFING_START_HIDDEN=1` / `BRIEFING_NO_TRAY=1` / `BRIEFING_DEVTOOLS=1` | 未设置 | 启动时不显示 / 不创建托盘 / 允许 DevTools |

启动 Java 时固定传入：`BRIEFING_LOCAL_TOKEN`（主进程每次启动新生成的 32 字节随机令牌）、
`BRIEFING_DATA_DIR`、`BRIEFING_FIXTURES_DIR`、`BRIEFING_PORT`、`BRIEFING_OFFLINE=true`。
令牌只存在于主进程/子进程环境变量与请求头中，不进入日志、IPC 返回值或页面。

## 测试

```powershell
cd desktop
npm.cmd test               # Node 单测，不需要 Electron 二进制或 Java 后端
npm.cmd run test:smoke:mock # Electron 端到端冒烟（内置模拟后端，不需要 Java）
npm.cmd run test:smoke      # Electron + 真实 Java 后端；jar 不存在时打印 SMOKE_SKIPPED 并退出 0
```

- `npm test` 覆盖：外链白名单（`url-policy`）、API 客户端请求头/无 `Origin`/包络与错误（本地 http 测试 server）、
  后端管理器令牌/启动/超时/退出/重试（注入假进程）、IPC 校验与来源校验、preload 暴露面（vm 沙箱执行）、
  全部 `contract/fixtures/briefing-latest.*.json` 的展示状态与 AQI/天气格式化规则。
- `npm run test:smoke:mock` 依次运行：`happy`（渲染、桥接、外链拒绝、待办增删改与持久化、409、刷新与轮询）、
  `states`（用契约 fixture 切换 stale/running/evening/manual/empty/first-failed/generating 状态并校验文案）、
  `backend-down`（无后端时的降级界面与重试）。设置 `BRIEFING_SMOKE_SCREENSHOT_DIR=<目录>` 可保存各状态截图。
- `npm run test:smoke` 以临时数据目录与随机端口启动 Electron → 托管 Java 后端 → 运行 `happy` 场景。
  模拟模式下可用 `node test/run-smoke.cjs --mock --scenario=happy|states|backend-down` 单独运行某个场景。
  真实模式默认宽松校验首屏内容（允许后端启动即补跑），但要求手动刷新成功；
  `BRIEFING_SMOKE_ALLOW_REFRESH_FAILURE=1` 可放宽刷新成功断言，`BRIEFING_SMOKE_STRICT=1` 让缺少 jar 时以退出码 2 结束。
  失败时保留临时目录（含 `result.json`、失败截图、`data/logs/server.log`）便于排查。

## 关键设计

- **后端不可用不白屏**：窗口立即加载，先显示“正在启动本地服务…”，再由主进程轮询 `/api/health`；
  超时/进程退出/连接失败时显示“后端不可用”面板与“重试”按钮（`app:retryBackend` 会重启子进程并重新生成令牌）。
- **统一 IPC 返回**：`{ ok: true, data }` 或 `{ ok: false, error: { code, message } }`；主进程校验待办入参、
  ID 与外链协议，并只信任主窗口 `webContents` 的调用。
- **渲染安全**：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；CSP 禁止联网与内联脚本；
  所有后端文本用 `textContent`/文本节点渲染，无 `innerHTML`；外链点击经 `window.briefing.openExternal` 由主进程再次校验。
- **状态机**：正常/旧快照（`is_stale`）/刷新中（有快照且 `last_attempt` 为 `queued`/`running`）/暂无/首次失败/生成中；
  后端已有进行中任务时自动每 1.8s 静默轮询 `latest`，完成后自动恢复。
- **手动刷新**：`generate` 成功后每 400ms 轮询 `/api/briefing/jobs/{id}`（上限 60s）；成功或失败后重新加载
  `latest` 与 `todos`，成功时调用 `app:notifyReady`（标题“简报已更新”，点击通知显示窗口）；409 显示冲突提示并重新加载/自动轮询。

## 已知边界

- Electron 45 不再在 `npm install` 时自动下载二进制（首次运行时懒下载）；失败时按上方镜像命令手动安装。
- 托盘左键切换依赖窗口失焦事件与点击事件的先后顺序（250ms 保护窗口）；在极端缓慢的输入设备上行为可能表现为“总是显示”。
- 通知在未安装开始菜单快捷方式的开发环境可能被 Windows 静默丢弃（`Notification.isSupported()` 为 true 但系统不展示），
  不影响 IPC 返回与业务闭环。
