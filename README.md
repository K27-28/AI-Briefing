# AI-Briefing

一款面向 Windows 桌面的 AI 智能简报卡片工具：Electron + Java，每天早晚自动生成新闻摘要、本地天气与待办卡片。

## 当前进度

- [x] 8.1 契约阶段：共享 JSON Schema、fixture、错误格式与时间规则，见 [contract/README.md](contract/README.md)
- [x] 8.2 离线闭环：离线 fixture → Java API（SQLite/Flyway、令牌与 Origin 校验、待办持久化、手动刷新）→ Electron 卡片
- [x] 8.3 数据采集：Open-Meteo 天气/AQI 与多源 RSS/Atom 并发采集、单源失败隔离、URL/标题去重与清洗管线（离线模式仍为默认）
- [ ] 8.4 生成与调度
- [ ] 8.5 演示打包

## 目录

| 路径 | 说明 |
|---|---|
| `contract/` | 冻结的 HTTP JSON 契约、共享 fixture 与 Node 契约测试 |
| `server/` | Spring Boot 3 + SQLite/Flyway 本地后端 |
| `desktop/` | Electron 桌面卡片（主进程 / preload / renderer） |
| `data/fixtures/` | 离线演示 fixture（见 [data/fixtures/README.md](data/fixtures/README.md)） |
| `logs/` | 运行日志目录占位，运行产物不入库 |

## 快速体验（8.2 离线闭环）

环境要求：Java 17 及以上、Maven 3.9 及以上、Node.js 20 及以上。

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

### 在线采集模式（8.3）

默认 `briefing.offline=true` 使用离线 fixture。启用真实天气与 RSS 采集：

```powershell
$env:BRIEFING_OFFLINE = "false"
$env:BRIEFING_DATA_DIR = "$env:TEMP\briefing-online"   # 可选：使用干净数据库，避免先读到 offline 种子快照
cd desktop
npm start
```

在线模式下，手动“立即刷新”或 `POST /api/briefing/generate` 会并发请求 Open-Meteo 预报/空气质量接口与配置的 RSS/Atom 源。单个 RSS 源失败或天气失败不会阻断其他来源；全部来源都不可用时本次生成失败并保留旧快照。默认采集源与超时见 `server/src/main/resources/application.yml`，可用环境变量覆盖：

- `BRIEFING_COLLECTOR_TIMEOUT_MS`：单源总超时（含重定向与响应体读取），默认 8000
- `BRIEFING_COLLECTOR_MAX_BODY_BYTES`：单个响应体大小上限，默认 4194304（4 MB）
- `BRIEFING_COLLECTOR_MAX_REDIRECTS`：最大重定向跳数，默认 5
- `BRIEFING_WEATHER_FORECAST_URL` / `BRIEFING_WEATHER_AIR_QUALITY_URL`
- `BRIEFING_RSS_HN_URL` / `BRIEFING_RSS_SSPAI_URL` / `BRIEFING_RSS_TECHCRUNCH_URL`

8.3 阶段未接入大模型，新闻摘要暂取 RSS 描述清洗截断文本，标题取最新保留新闻标题；8.4 再接 LLM 与定时补跑。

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
