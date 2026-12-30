# 本地自托管字体（AI 简报桌面端）

本目录存放「Anthropic 产品设计 / calm frontier editorial」界面使用的三套字体。
所有字体均以 **WOFF2 静态文件完全本地自托管**，由 `renderer/style.css` 顶部的 `@font-face` 通过相对路径加载，
`font-display: swap`；页面 CSP 保持 `font-src 'self'`，**不请求 Google Fonts 或任何外部网络**，也不保留任何 npm 运行时依赖。

## 字体清单

| 角色 | CSS `font-family` | 本地文件 | 来源 npm 包（版本） | 字重 / 轴 | 样式 | 许可 |
|---|---|---|---|---|---|---|
| Serif：主标题、节标题、关键结论、新闻标题、待办标题 | `Newsreader` | `newsreader-latin-standard-normal.woff2` | `@fontsource-variable/newsreader@6.0.2` | `wght 200–800` + `opsz`（standard 轴束） | normal | OFL-1.1（`LICENSE-Newsreader.txt`） |
| Serif 斜体 | `Newsreader` | `newsreader-latin-standard-italic.woff2` | 同上 | 同上 | italic | 同上 |
| Sans：UI、正文、按钮、标签、输入框、辅助说明 | `Instrument Sans` | `instrument-sans-latin-wght-normal.woff2` | `@fontsource-variable/instrument-sans@6.0.0` | `wght 400–700` | normal | OFL-1.1（`LICENSE-InstrumentSans.txt`） |
| Sans 斜体 | `Instrument Sans` | `instrument-sans-latin-wght-italic.woff2` | 同上 | 同上 | italic | 同上 |
| Mono：KPI、温度/降水/AQI、时间、计数、来源/方法/证据标签、数据数值（`tabular-nums`） | `IBM Plex Mono` | `ibm-plex-mono-latin-400-normal.woff2`、`ibm-plex-mono-latin-500-normal.woff2` | `@fontsource/ibm-plex-mono@6.0.1` | 400 / 500 | normal | OFL-1.1（`LICENSE-IBMPlexMono.txt`） |

- 仅取 **latin** 子集（含拉丁字母、数字、常用标点与货币符号）；`unicode-range` 写在 `style.css` 的 `@font-face` 中。
- 三套字体均不含中日韩字形。中文由 `style.css` 中各字体栈声明的系统 CJK 回退字体渲染：
  Serif 回退到 `Noto Serif SC` / `Source Han Serif SC` / `Songti SC` / `STSong` / `SimSun`，
  Sans 回退到 `Noto Sans SC` / `PingFang SC` / `Microsoft YaHei UI` / `Microsoft YaHei`；
  Mono 元素中的中文（例如“降水 12%”）回退到 `Noto Sans SC` / `Microsoft YaHei`。
- 字体加载失败（文件缺失/损坏）时浏览器自动按上述字体栈回退到系统 serif / sans-serif / monospace，不阻塞渲染。

## 来源与许可

- **Newsreader** — Copyright 2020 The Newsreader Project Authors（<http://github.com/productiontype/Newsreader>）
- **Instrument Sans** — Copyright 2022 The Instrument Sans Project Authors（<https://github.com/Instrument/instrument-sans>）
- **IBM Plex Mono** — Copyright © 2017 IBM Corp. with Reserved Font Name "Plex"

三者均以 SIL Open Font License 1.1 发布，许可全文见同目录 `LICENSE-*.txt`。
文件取自 Fontsource 发布的 npm 包（对上游字体仅做子集切分，未修改字形）。

## 更新方式

```powershell
# 在仓库外的临时目录操作，不向 desktop/ 引入字体 npm 依赖
npm install @fontsource-variable/newsreader @fontsource-variable/instrument-sans @fontsource/ibm-plex-mono
# 从 node_modules 的 files/ 目录复制上表列出的 woff2 与各包 LICENSE 到本目录，并同步更新上表版本号与 style.css 中的 @font-face
```
