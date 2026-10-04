# P2 实现计划：思维导图 + 视频问答 + 导出

日期：2026-10-04　基于：P1 已完成（master@dc10840，155 测试全绿）

## 范围

- ✅ 思维导图：LLM 生成嵌套 JSON 树，面板渲染可折叠缩进列表
- ✅ 视频问答：面板内提问，LLM 带字幕上下文回答（单轮）
- ✅ 导出：Markdown（总结全文）+ SRT 字幕文件，blob 下载
- ❌ 不做：多轮对话历史、检索式长视频问答、导图 PNG 导出、快捷键

## 设计决策

### 1. Transcript 保留（问答/导图/导出都需要）

SW 内存 `Map<key, TranscriptResult>`（key = source:videoId-cid），cap 8 条 LRU。
`handleSummarize` 成功后写入。问答/导出/导图请求若 miss → 用请求里携带的 payload（source/videoId/cid/tracks）重新 `defaultFetchTranscript`。SW 被杀后自动回源，接口语义不变。

### 2. 问答（ASK_VIDEO）

- `{type:'ASK_VIDEO', source, videoId, cid?, tracks?, question}`
- transcript 格式化 ≤ 50K 字符直接进 context；超长时只发「TL;DR+章节」摘要 + 提示模型回答受限（P2 简化，不做 chunk 检索）
- prompt：`buildQaPrompt(context, question, lang)` → 纯文本回答（不要 JSON）
- 面板底部输入框 + 提问按钮，回答追加渲染在输入框上方

### 3. 思维导图（MINDMAP）

- `{type:'MINDMAP', source, videoId, cid?, tracks?}` → 沿用缓存机制（cacheKey 加 `mm:` 前缀）
- `buildMindmapPrompt(context, lang)` → 输出 `{title, children:[{title, children?}]}` 嵌套树，深度 ≤3，节点 ≤30
- `parseMindmapJson(raw)` → 容错同 parseSummaryJson（剥 fence、找首个对象、递归校验）；失败走 repair 一次再降级
- 渲染：`renderMindmapHtml(node)` 递归 `<ul>`，可折叠（`<details>` 原生实现，零 JS）

### 4. 导出（EXPORT）

- `{type:'EXPORT', kind:'md'|'srt', ...payload}` → SW 返回 `{ok:true, filename, content}`
- md：`buildMarkdown(summary, {title, url, language})` — 标题+概述+要点+章节（`[mm:ss] title — summary`）
- srt：`buildSrt(segments)` — 标准序号/时间码格式（`HH:MM:SS,mmm`）
- 下载在 content script 侧：`Blob` + `<a download>`，无需 downloads 权限；文件名 `videoId-kind.ext`（安全）

### 5. 面板 UI

actions 行改为两行：`重新生成 | 思维导图 | 导出MD | 导出字幕 | 设置`（小按钮）。
导图/问答结果显示在 body 区（替换或追加：导图点击后 body 显示树，带「返回总结」链接；问答在 body 底部输入框，QA 对以列表追加）。

## 任务拆分

| # | 任务 | 文件 |
|---|---|---|
| P2-1 | transcript 内存缓存 + Q&A prompt/服务 + ASK_VIDEO/EXPORT 消息路由 | `lib/transcript-store.ts`、`lib/summarize/qa-prompt.ts`、service/background 扩展 |
| P2-2 | 思维导图 prompt + 解析 + service 路径 | `lib/summarize/mindmap.ts` |
| P2-3 | 导出构建器 + EXPORT 消息 | `lib/export.ts` |
| P2-4 | 面板 UI 整合 | `lib/panel/{panel,render}.ts`、`entrypoints/content.ts` |
| P2-5 | 验收清单更新 + 全量验证 | docs |

## 消息协议汇总（新增）

```
ASK_VIDEO  {source,videoId,cid?,tracks?,question} → {ok:true,answer} | {ok:false,code,message}
MINDMAP    {source,videoId,cid?,tracks?} → {ok:true,mindmap:MindmapNode} | {ok:false,...}
EXPORT     {kind:'md'|'srt',source,videoId,cid?,tracks?,title?} → {ok:true,filename,content} | {ok:false,...}
```

MindmapNode: `{title: string, children?: MindmapNode[]}`

## 验收

见 `docs/manual-checklist.md` 增补 P2 段。
