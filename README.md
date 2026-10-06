# 视频总结

一键为 YouTube / Bilibili 视频生成结构化总结的浏览器扩展：TL;DR + 要点 + 可点击跳转的时间戳章节。

## 功能

- 侧边面板（Shadow DOM 注入，不受页面样式影响）
- 字幕提取：B站 CC + **AI 字幕**（WBI 签名兜底，复用登录态）；YouTube 四级级联：
  1. timedtext 页面同源直抓
  2. Innertube `get_transcript`（"显示文字稿"官方 API）
  3. 借播放器字幕请求——开 CC 触发的 timedtext URL 自带 PO Token，经资源计时 API 复用
  4. Innertube 客户端轮换（ANDROID/IOS/MWEB，应对分批 PO Token 推送）
- 总结模型：
  - **BYOK**：任意 OpenAI 兼容端点（DeepSeek、OpenAI、Gemini、Moonshot、通义、本地 Ollama 等），Key 仅存本机 `storage.local`
  - **Gemini Nano**：Chrome 128+ 内置端侧模型，免配置兜底
- **无字幕视频兜底**（B站）三级级联：
  1. B站官方 AI 产物（conclusion 接口的官方 ASR 字幕，免下载音频免配额）
  2. **浏览器本地 ASR**——offscreen 文档跑 transformers.js Whisper：**WebGPU 显卡加速**（无卡回退 WASM CPU），tiny/base/small 三档可选，模型可预下载/查看缓存/删除，免 key 免配额、音频不出本机
  3. 云端 ASR——OpenAI 兼容端点（预设 Groq / SiliconFlow，后者国内直连）
- 长视频自动分段总结再合并（map-reduce）
- 章节时间戳点击跳转播放位置
- **思维导图**：一键生成可折叠嵌套树
- **视频问答**：面板内提问，基于字幕上下文回答
- **字幕轨选择**：多轨视频（如中英双 CC）面板下拉手动指定语言轨，覆盖自动选择
- **导出**：Markdown 总结 + SRT 字幕文件；「复制MD」一键复制，直接粘贴进 Obsidian / Notion
- **分享**：一键发布 Telegraph 匿名页，链接自动复制（仅上传总结正文，不含密钥/字幕原文）
- **总结历史**：选项页列出全部已生成总结/导图（标题、平台、时间），可打开原视频或单条删除
- 同视频缓存（TTL 30 天 + LRU 200 条上限），可手动重新生成
- 中/英文总结输出

## 安装与加载

```bash
npm install
npm run build   # 或 npm run zip 打包 zip
```

`chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选择 `.output/chrome-mv3`。

首次使用：打开扩展「选项」页，选择模型来源（自动 / BYOK / Nano），BYOK 填 endpoint + key + model 保存（会请求对应域名权限）。

## 开发

```bash
npm run dev        # 开发模式（HMR）
npm test           # Vitest 单测
npx tsc --noEmit   # 类型检查
npx wxt build      # 构建 chrome-mv3
```

技术栈：WXT + TypeScript，Manifest V3。架构见 `docs/superpowers/specs/`。

## 路线图

- ~~P2：思维导图、视频问答、Markdown/字幕导出~~ ✅ 已完成
- ~~P3：无字幕兜底~~ ✅ 已完成（B站官方 AI 产物 / 浏览器本地 Whisper / 云端 ASR）
- P4：抖音/小红书/播客/本地文件支持；多模态画面理解

## 手动验收

见 `docs/manual-checklist.md`。
