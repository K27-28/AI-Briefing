# AI-Briefing

一款面向 Windows 桌面的 AI 智能简报卡片工具：Electron + Java，每天早晚自动生成新闻摘要、本地天气与待办卡片。

## 当前进度

- [x] 8.1 契约阶段：共享 JSON Schema、fixture、错误格式与时间规则，见 [contract/README.md](contract/README.md)
- [ ] 8.2 离线闭环
- [ ] 8.3 数据采集
- [ ] 8.4 生成与调度
- [ ] 8.5 演示打包

## 契约测试

```bash
cd contract
npm install
npm test
```

Windows PowerShell 使用 `npm.cmd install` 与 `npm.cmd test`。
