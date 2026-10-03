# AI 视频总结浏览器插件 — P1 MVP 设计文档

日期：2026-10-03
状态：已确认

## 1. 背景与定位

面向国内外双市场的 AI 视频总结浏览器扩展。市场结论：纯"总结按钮"价值趋零（YouTube/B站原生功能+豆包免费），差异化在**多平台覆盖 + 时间戳跳转 + BYOK 隐私友好 + 可演进为知识工作流**。

P1 目标：最小闭环验证核心价值——在 YouTube / B站视频页一键生成带时间戳的结构化总结，零后端、零账号、开箱即用。

## 2. 范围

### 2.1 P1 做

- Manifest V3 扩展，Chrome/Edge 首发（架构兼容 Firefox）
- 视频平台：YouTube、Bilibili（字幕路线）
- 一键总结：TL;DR + 要点列表 + 时间戳章节（点击跳转播放位置）
- LLM 接入：BYOK（OpenAI 兼容协议）+ Chrome 内置 Gemini Nano 免费兜底
- 设置页：endpoint / key / model / 总结输出语言（中/英）

### 2.2 P1 不做（已明确边界）

- 抖音/小红书/播客/本地文件 → P3（需后端 ASR）
- 思维导图、视频 Q&A、导出 → P2
- 账号体系、付费、云端同步
- 无字幕视频：提示"暂不支持"，不做 ASR 兜底（预留接口位）

### 2.3 演进路线

| 阶段 | 内容 |
|---|---|
| P1 | MVP：YouTube+B站字幕总结，BYOK + Gemini Nano |
| P2 | 思维导图、视频 Q&A、Markdown/字幕导出 |
| P3 | 轻后端：ASR 兜底（yt-dlp+Whisper/Groq）→ 抖音/小红书/播客/本地文件 |
| P4 | Gemini 多模态画面理解 |

## 3. 技术栈

- **WXT + TypeScript**：MV3 构建、HMR、多浏览器打包
- **UI**：Content Script 注入 Shadow DOM 面板（样式隔离），不引 React 等重框架
- **测试**：Vitest 单测 + 手动验证清单
- **存储**：`chrome.storage.local`（API key、设置、总结缓存）

## 4. 架构

```
视频页 (youtube.com / bilibili.com)
  └─ Content Script
       ├─ 检测视频页变化（SPA 路由监听）
       ├─ 注入 Shadow DOM 侧边面板
       └─ 点击「总结」→ chrome.runtime 消息
            │
  └─ Service Worker (background)
       ├─ TranscriptExtractor
       │    ├─ YouTubeExtractor: watch 页 ytcfg/captionTracks → JSON3 字幕
       │    └─ BilibiliExtractor: x/player/v2 API → subtitle_url → JSON 字幕
       ├─ LLMRouter
       │    ├─ OpenAICompatProvider（BYOK：endpoint+key+model）
       │    └─ GeminiNanoProvider（Chrome Prompt API，本地免配置）
       └─ Summarizer：切块 → prompt → 结构化 JSON → 校验
            │
  └─ chrome.storage.local：key、设置、按 videoId 缓存总结
```

## 5. 模块设计

### 5.1 Content Script

- 匹配 `youtube.com/watch*`、`bilibili.com/video/*`
- SPA 导航检测（YouTube/B站均为单页应用，监听 `yt-navigate-finish` / `urlchange` 轮询）
- 注入面板：默认折叠为一个悬浮入口按钮，点击展开侧边面板
- 提供 `seekTo(seconds)`：操作页面 `video` 元素 `currentTime`

### 5.2 TranscriptExtractor

统一接口：

```ts
interface TranscriptSegment { start: number; duration: number; text: string }
interface TranscriptResult {
  videoId: string; title: string; source: 'uploaded' | 'auto';
  segments: TranscriptSegment[];
}
```

**YouTube**：content script 从 `ytInitialPlayerResponse` / `ytcfg` 提取 `INNERTUBE_API_KEY` 与 captionTracks；优先作者上传字幕，其次自动字幕；请求 `captionTracks` 的 `fmt=json3` 地址拿带时间戳字幕。**只复用页面已暴露的数据，不调高风险接口**。

**Bilibili**：`https://api.bilibili.com/x/player/v2?bvid=&cid=`（携带用户登录 cookie，`host_permissions` 覆盖 bilibili.com）→ `subtitle.subtitles[0].subtitle_url` → aisubtitle JSON `[{from, to, content}]`。cid 从页面 `__INITIAL_STATE__` 取。未登录/无字幕返回明确错误码。

**无字幕**：返回 `NO_CAPTIONS`，UI 提示"该视频暂无字幕，暂不支持"。

### 5.3 LLMRouter

```ts
interface LLMProvider {
  id: string;
  isAvailable(): Promise<boolean>;
  summarize(input: SummarizeInput): Promise<Summary>;
}
```

- **OpenAICompatProvider**：`POST {endpoint}/chat/completions`，`Authorization: Bearer {key}`。设置页预置下拉：OpenAI / DeepSeek / Moonshot(Kimi) / Gemini(OpenAI-compat) / 通义 / 自定义。
- **GeminiNanoProvider**：Chrome 128+ Prompt API（`LanguageModel`）。注意：Prompt API 在 service worker 中不一定可用，需经 offscreen document 或 content script 上下文调用——实现时验证，若 worker 不可用则由 content script 直接跑 Nano 路径。
- **路由策略**：已配置 BYOK → 用 BYOK；否则探测 Nano 可用 → Nano；都不可用 → 面板引导去设置页。

### 5.4 Summarizer

- **输入**：TranscriptResult → 拼接带 `[mm:ss]` 前缀的字幕文本
- **切块**：字符数 < 80K 单次调用；超过则按语义边界（相邻时间戳间隙/句边界）切成 ~每段 5 分钟窗口，map-reduce：分段总结 → 合并生成最终结构
- **输出契约**（JSON Schema，模型需严格输出）：

```json
{
  "tldr": "一句话总结",
  "keyPoints": ["要点1", "要点2"],
  "chapters": [{ "ts": 83, "title": "章节名", "summary": "该段要点" }]
}
```

- `chapters.ts` 必须是字幕中出现的真实时间点（校验器检查偏差，偏差过大的 ts 吸附到最近字幕起始点）
- JSON 解析失败 → 带修复提示重试 1 次 → 仍失败降级为纯文本渲染
- 总结语言：设置项 `summaryLanguage: 'zh' | 'en'`，注入 prompt

### 5.5 设置页（options page）

- Provider 选择：BYOK / Gemini Nano / 自动
- BYOK：服务商下拉 + endpoint（可改）+ API key + model 名
- 总结语言、面板默认展开/折叠
- key 仅存 storage.local，UI 上打码显示

### 5.6 缓存

- 键：`{source}:{videoId}:{providerId}:{lang}` → Summary
- 同一视频同一模型重复打开面板直接读缓存；提供"重新生成"按钮

## 6. 错误处理

| 场景 | 行为 |
|---|---|
| 无字幕/会员专享视频 | 面板提示不可总结，不白屏 |
| B站未登录 | 提示"请登录 B 站后重试" |
| 字幕抓取网络失败 | 错误提示 + 重试按钮 |
| LLM 请求失败/超时 | 错误提示 + 重试；字幕结果保留不重复拉取 |
| 未配置 key 且 Nano 不可用 | 面板引导跳转设置页 |
| JSON 输出非法 | 自动重试 1 次 → 降级纯文本 |

## 7. 权限声明（manifest）

- `storage` — 设置与缓存
- `host_permissions`: `*://*.youtube.com/*`, `*://*.bilibili.com/*`（字幕 API）
- `offscreen` — 仅当 Nano 需要 offscreen 上下文时
- 不申请 `tabs`/`cookies` 等高危权限（隐私卖点）

## 8. 测试与验收

**单测（Vitest）**：
- YouTube JSON3 字幕解析、B站字幕 JSON 解析
- 切块边界逻辑（长视频 map-reduce 分片正确性）
- Summary JSON 校验/重试/降级路径
- 时间戳吸附逻辑

**手动验收清单**：
- YouTube：有 CC 视频、仅自动字幕视频、无字幕视频（提示路径）
- B站：有 CC 字幕视频、无字幕视频、未登录态
- BYOK：DeepSeek/Gemini 至少各跑通一个真实 key
- Nano 回退路径（Chrome 128+）
- 时间戳点击跳转、缓存命中、重新生成

## 9. 非目标与风险

- 字幕接口是逆向/半公开接口，有失效风险 → extractor 做可替换策略层，失败时给出明确报错而非静默
- Gemini Nano 可用性受 Chrome 版本/地区限制 → 仅作兜底，不作为唯一免费路径宣传
- B站字幕 API 依赖登录态，风控可能导致空字幕 → 错误提示区分"无字幕"与"被风控"
