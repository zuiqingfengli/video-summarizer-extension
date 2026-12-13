# 贡献指南

欢迎提 Issue 和 PR。本项目是一个基于 **WXT + TypeScript** 的浏览器扩展（Manifest V3），支持 YouTube / Bilibili 视频总结。

## 开发环境

- Node.js 18+（建议 20 及以上）
- npm

## 本地开发

```bash
npm install
npm run dev        # 开发模式（HMR）
```

加载调试：`chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选择 `.output/chrome-mv3`。

## 提交前必过的检查

```bash
npm run typecheck  # tsc --noEmit 类型检查
npm run lint       # biome check . 代码风格/静态检查
npm test           # vitest run 单元测试
npm run build      # 构建 chrome-mv3
```

四项全绿再提 PR。

## 代码约定

- **测试先行（TDD）**：先写/改测试，再实现；新功能与修 bug 都要带测试。
- **提交信息**用 Conventional Commits 前缀：`feat:` / `fix:` / `perf:` / `refactor:` / `docs:` / `test:` / `chore:`，描述用中文也可以。
- **绝不提交密钥**：API Key 只存用户本机 `storage.local`，不要把任何 Key / Token / `.env` 写进代码或提交历史。
- **一个 PR 聚焦一件事**，并附验证方式（改了哪些文件、如何复现与验证）。

## 目录速览

- `entrypoints/`：扩展入口（background、content、options、offscreen）
- `lib/`：核心逻辑（extractors、llm、summarize、panel、asr、cache 等）
- `tests/`：Vitest 单元测试
- `docs/`：设计与分析文档

## 报告问题

请附：复现步骤、平台（YouTube / Bilibili）、视频链接或样本、浏览器版本，以及选项页「诊断」信息（诊断页支持一键复制）。
