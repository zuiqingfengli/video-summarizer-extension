# AI 视频总结扩展 P1 MVP 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 构建 Manifest V3 浏览器扩展，在 YouTube/B站视频页一键生成带时间戳的 AI 结构化总结。

**架构：** Content Script 注入 Shadow DOM 面板 → Service Worker 编排（字幕抽取 → LLM 路由 → 总结 → 缓存）。BYOK（OpenAI 兼容协议）直连用户配置的端点；Gemini Nano 经 offscreen document 作为免配置兜底。无自建后端。

**技术栈：** WXT + TypeScript + Vitest（纯逻辑单测，chrome API 全部注入/桩化）。

**规格：** `docs/superpowers/specs/2026-10-03-video-summarizer-extension-design.md`

---

## 文件结构

```
wxt.config.ts                    — 扩展清单与构建配置
package.json / tsconfig.json / vitest.config.ts / .gitignore
entrypoints/
  background.ts                  — service worker：消息路由（薄，委托给 lib/summarize-service）
  content.ts                     — 视频页检测、页面数据探针、面板注入
  options/index.html + main.ts   — 设置页
  offscreen/index.html + nano.ts — Gemini Nano 执行环境（offscreen document）
lib/
  types.ts                       — 全部共享类型 + VideoSummaryError
  settings.ts                    — 设置读写 + endpoint 权限申请
  cache.ts                       — 总结缓存
  page-probe.ts                  — content script 向页面世界取数的通用探针
  extractors/
    youtube.ts                   — JSON3 解析、playerResponse/captionTracks 提取、字幕抓取
    bilibili.ts                  — bvid/cid 提取、player/v2 + aisubtitle 抓取
  summarize/
    transcript.ts                — 字幕格式化与切块
    prompt.ts                    — system/user prompt 构建
    parse.ts                     — LLM 输出解析、时间戳吸附
    index.ts                     — 编排：单次 / map-reduce / 重试 / 降级
  llm/
    provider.ts                  — LLMProvider 接口（在 types.ts 亦可，此处 re-export）
    openai-compat.ts             — BYOK provider
    gemini-nano.ts               — worker 侧 Nano 客户端（消息中继到 offscreen）
    router.ts                    — provider 选择
  summarize-service.ts           — 可测试的编排入口 handleSummarize(deps)
  panel/
    panel.ts                     — Shadow DOM 面板渲染与交互
    render.ts                    — 纯渲染辅助（可测）
tests/                           — *.test.ts（vitest，node 环境）
```

---

### 任务 1：项目脚手架

**文件：**
- 创建：`package.json`
- 创建：`wxt.config.ts`
- 创建：`tsconfig.json`
- 创建：`vitest.config.ts`
- 创建：`.gitignore`

- [ ] **步骤 1：写 package.json**

```json
{
  "name": "video-summarizer-extension",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "wxt",
    "build": "wxt build",
    "zip": "wxt zip",
    "test": "vitest run",
    "postinstall": "wxt prepare"
  },
  "devDependencies": {
    "typescript": "^5.6.0",
    "vitest": "^2.1.0",
    "wxt": "^0.19.0"
  }
}
```

- [ ] **步骤 2：写 wxt.config.ts**

```ts
import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: {
    name: '视频总结',
    description: '一键生成视频结构化总结：要点 + 时间戳章节',
    permissions: ['storage', 'offscreen'],
    host_permissions: [
      '*://*.youtube.com/*',
      '*://*.bilibili.com/*',
      '*://*.hdslb.com/*',
    ],
    optional_host_permissions: ['*://*/*'],
  },
});
```

- [ ] **步骤 3：写 tsconfig.json / vitest.config.ts / .gitignore**

```json
// tsconfig.json
{ "extends": "./.wxt/tsconfig.json", "include": ["entrypoints/**/*", "lib/**/*", "tests/**/*"] }
```

```ts
// vitest.config.ts
import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { environment: 'node', include: ['tests/**/*.test.ts'] } });
```

```gitignore
# .gitignore
node_modules
.wxt
.output
*.zip
```

- [ ] **步骤 4：安装并验证**

```bash
npm install
npx wxt prepare
npx vitest run --passWithNoTests
```

预期：`.wxt/tsconfig.json` 由 postinstall 生成；vitest 无测试可跑但正常退出。
注意：此时 entrypoints/lib/tests 目录尚不存在，`tsc --noEmit` 会报 "No inputs found"——类型检查从任务 2 起才有意义。

- [ ] **步骤 5：Commit**

```bash
git init && git add -A && git commit -m "chore: scaffold WXT extension project"
```

---

### 任务 2：共享类型 + 设置 + 缓存

**文件：**
- 创建：`lib/types.ts`
- 创建：`lib/settings.ts`
- 创建：`lib/cache.ts`
- 测试：`tests/settings.test.ts`、`tests/cache.test.ts`
- 测试辅助：`tests/fakes.ts`

- [ ] **步骤 1：写类型（无测试，纯定义）**

```ts
// lib/types.ts
export interface TranscriptSegment { start: number; duration: number; text: string }
export type VideoSource = 'youtube' | 'bilibili';
export interface VideoRef { source: VideoSource; videoId: string; cid?: number; title?: string }
export interface TranscriptResult {
  videoId: string; title: string; trackKind: 'uploaded' | 'auto'; language?: string;
  segments: TranscriptSegment[];
}
export interface Chapter { ts: number; title: string; summary: string }
export interface Summary { tldr: string; keyPoints: string[]; chapters: Chapter[]; rawText?: string }
export interface Prompt { system: string; user: string }
export interface LLMProvider {
  id: string;
  isAvailable(): Promise<boolean>;
  complete(p: Prompt): Promise<string>;
}
export type ProviderMode = 'auto' | 'byok' | 'nano';
export interface Settings {
  providerMode: ProviderMode; endpoint: string; apiKey: string; model: string;
  summaryLanguage: 'zh' | 'en'; panelDefaultOpen: boolean;
}
export interface KVStore {
  get(key: string | string[]): Promise<Record<string, any>>;
  set(items: Record<string, any>): Promise<void>;
}
export type ErrorCode = 'NO_CAPTIONS' | 'NEED_LOGIN' | 'NO_PROVIDER' | 'FETCH_FAILED' | 'LLM_FAILED';
export class VideoSummaryError extends Error {
  constructor(public code: ErrorCode, message: string) { super(message); this.name = 'VideoSummaryError'; }
}
```

- [ ] **步骤 2：写测试辅助 + settings 测试**

```ts
// tests/fakes.ts —— 内存版 chrome.storage.local
export function fakeStorage() {
  const data: Record<string, any> = {};
  return {
    get: async (k: string | string[]) => {
      const keys = Array.isArray(k) ? k : [k];
      return Object.fromEntries(keys.filter(x => x in data).map(x => [x, data[x]]));
    },
    set: async (obj: Record<string, any>) => { Object.assign(data, obj); },
    _data: data,
  };
}
```

```ts
// tests/settings.test.ts
import { describe, it, expect } from 'vitest';
import { getSettings, saveSettings, endpointOrigin, DEFAULT_SETTINGS } from '../lib/settings';
import { fakeStorage } from './fakes';

describe('settings', () => {
  it('returns defaults when empty', async () => {
    const s = await getSettings(fakeStorage() as any);
    expect(s).toEqual(DEFAULT_SETTINGS);
  });
  it('persists and merges partial', async () => {
    const st = fakeStorage() as any;
    await saveSettings({ ...DEFAULT_SETTINGS, apiKey: 'k1', model: 'deepseek-chat' }, st);
    const s = await getSettings(st);
    expect(s.apiKey).toBe('k1');
    expect(s.providerMode).toBe('auto');
  });
  it('endpointOrigin extracts origin', () => {
    expect(endpointOrigin('https://api.deepseek.com/v1')).toBe('https://api.deepseek.com');
    expect(endpointOrigin('not a url')).toBeNull();
  });
});
```

```ts
// tests/cache.test.ts
import { describe, it, expect } from 'vitest';
import { cacheKey, getCached, setCached } from '../lib/cache';
import { fakeStorage } from './fakes';

const sum = { tldr: 't', keyPoints: ['a'], chapters: [] };

describe('cache', () => {
  it('builds stable key', () => {
    expect(cacheKey({ source: 'youtube', videoId: 'x', provider: 'byok', lang: 'zh' }))
      .toBe('sum:youtube:x:byok:zh');
  });
  it('round-trips summary', async () => {
    const st = fakeStorage() as any;
    await setCached('k1', sum, st);
    expect(await getCached('k1', st)).toMatchObject(sum);
    expect(await getCached('missing', st)).toBeNull();
  });
});
```

- [ ] **步骤 3：运行测试确认失败**

`npm test` → 预期 FAIL：`Cannot find module '../lib/settings'`。

- [ ] **步骤 4：实现 settings.ts 与 cache.ts**

```ts
// lib/settings.ts
import { browser } from 'wxt/browser';
import type { Settings } from './types';

export const DEFAULT_SETTINGS: Settings = {
  providerMode: 'auto',
  endpoint: 'https://api.deepseek.com',
  apiKey: '',
  model: 'deepseek-chat',
  summaryLanguage: 'zh',
};
const KEY = 'settings';
type Store = Pick<typeof browser.storage.local, 'get' | 'set'>;

export async function getSettings(storage: Store = browser.storage.local): Promise<Settings> {
  const raw = await storage.get(KEY);
  return { ...DEFAULT_SETTINGS, ...(raw?.[KEY] ?? {}) };
}
export async function saveSettings(s: Settings, storage: Store = browser.storage.local) {
  await storage.set({ [KEY]: s });
}
export function endpointOrigin(endpoint: string): string | null {
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.hostname}`;
  } catch { return null; }
}
// 注意：permissions.request 必须在用户手势上下文（options 页点击）中调用，
// 在 service worker 中调用会被 Chrome 拒绝——调用方约束见 options 页保存逻辑。
export async function ensureEndpointPermission(
  endpoint: string,
  perms: Pick<typeof browser.permissions, 'contains' | 'request'> = browser.permissions,
): Promise<boolean> {
  const origin = endpointOrigin(endpoint);
  if (!origin || !perms) return false;
  try {
    const perm = { origins: [`${origin}/*`] };
    if (await perms.contains(perm)) return true;
    return await perms.request(perm);
  } catch { return false; }
}
```

```ts
// lib/cache.ts
import { browser } from 'wxt/browser';
import type { Summary } from './types';

type Store = Pick<typeof browser.storage.local, 'get' | 'set'>;
export function cacheKey(p: { source: string; videoId: string; provider: string; lang: string }) {
  return `sum:${p.source}:${p.videoId}:${p.provider}:${p.lang}`;
}
export async function getCached(key: string, storage: Store = browser.storage.local): Promise<Summary | null> {
  const r = await storage.get(key);
  return (r?.[key] as Summary) ?? null;
}
export async function setCached(key: string, s: Summary, storage: Store = browser.storage.local) {
  await storage.set({ [key]: { ...s, _cachedAt: Date.now() } });
}
```

- [ ] **步骤 5：运行测试确认通过 → Commit**

`npm test` 全绿后：
```bash
git add -A && git commit -m "feat: settings, cache, shared types"
```

---

### 任务 3：YouTube 字幕解析与页面数据提取

**文件：**
- 创建：`lib/extractors/youtube.ts`
- 测试：`tests/youtube.test.ts`

- [ ] **步骤 1：写失败测试**

```ts
// tests/youtube.test.ts
import { describe, it, expect } from 'vitest';
import { parseJson3, extractJsonObject, getCaptionTracks, pickTrack } from '../lib/extractors/youtube';

const json3 = { events: [
  { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'hello ' }, { utf8: 'world' }] },
  { tStartMs: 3500, dDurationMs: 500 },                      // 无 segs → 跳过
  { tStartMs: 4000, dDurationMs: 1000, segs: [{ utf8: 'next\nline' }] },
]};

describe('parseJson3', () => {
  it('maps events to segments', () => {
    const segs = parseJson3(json3);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toEqual({ start: 1, duration: 2, text: 'hello world' });
    expect(segs[1].text).toBe('next line');
  });
  it('handles empty', () => { expect(parseJson3({})).toEqual([]); });
});

describe('extractJsonObject', () => {
  it('extracts balanced-brace JSON after marker', () => {
    const html = `<script>var ytInitialPlayerResponse = {"a":{"b":"x}y"},"z":1};</script>`;
    expect(extractJsonObject(html, 'ytInitialPlayerResponse')).toEqual({ a: { b: 'x}y' }, z: 1 });
  });
  it('returns null when marker missing', () => {
    expect(extractJsonObject('<html></html>', 'ytInitialPlayerResponse')).toBeNull();
  });
});

describe('caption tracks', () => {
  const pr = { captions: { playerCaptionsTracklistRenderer: { captionTracks: [
    { baseUrl: 'https://t1', languageCode: 'en', kind: 'asr' },
    { baseUrl: 'https://t2', languageCode: 'en' },
    { baseUrl: 'https://t3', languageCode: 'zh' },
  ] } } };
  it('getCaptionTracks reads renderer list', () => {
    expect(getCaptionTracks(pr)).toHaveLength(3);
    expect(getCaptionTracks({})).toEqual([]);
  });
  it('pickTrack prefers uploaded over asr', () => {
    expect(pickTrack(getCaptionTracks(pr), 'en')!.baseUrl).toBe('https://t2');
  });
  it('pickTrack prefers requested lang', () => {
    expect(pickTrack(getCaptionTracks(pr), 'zh')!.baseUrl).toBe('https://t3');
  });
  it('pickTrack falls back to first when lang missing', () => {
    expect(pickTrack(getCaptionTracks(pr), 'fr')!.baseUrl).toBe('https://t2');
  });
});
```

- [ ] **步骤 2：运行确认失败** → `npm test` FAIL（模块不存在）。

- [ ] **步骤 3：实现**

```ts
// lib/extractors/youtube.ts
import { TranscriptSegment, VideoSummaryError } from '../types';

export interface CaptionTrack { baseUrl: string; languageCode: string; kind?: string; name?: string }

export function parseJson3(j: any): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  for (const e of j?.events ?? []) {
    if (!e.segs) continue;
    const text = e.segs.map((s: any) => s.utf8 ?? '').join('').replace(/\s+/g, ' ').trim();
    if (text) out.push({ start: (e.tStartMs ?? 0) / 1000, duration: (e.dDurationMs ?? 0) / 1000, text });
  }
  return out;
}

export function extractJsonObject(text: string, marker: string): any | null {
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const start = text.indexOf('{', idx);
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

export function getCaptionTracks(playerResponse: any): CaptionTrack[] {
  return playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
}

export function pickTrack(tracks: CaptionTrack[], prefLang?: string): CaptionTrack | null {
  if (!tracks.length) return null;
  const uploaded = tracks.filter(t => t.kind !== 'asr');
  const pool = uploaded.length ? uploaded : tracks;
  if (prefLang) {
    const hit = pool.find(t => t.languageCode === prefLang || t.languageCode?.startsWith(prefLang));
    if (hit) return hit;
  }
  return pool[0];
}

export async function fetchYouTubeTranscript(
  videoId: string, title: string, tracks: CaptionTrack[], prefLang: string | undefined,
  fetcher: typeof fetch = fetch,
) {
  const track = pickTrack(tracks, prefLang);
  if (!track) throw new VideoSummaryError('NO_CAPTIONS', '该视频没有可用字幕');
  const sep = track.baseUrl.includes('?') ? '&' : '?';
  const res = await fetcher(`${track.baseUrl}${sep}fmt=json3`);
  if (!res.ok) throw new VideoSummaryError('FETCH_FAILED', `字幕请求失败 ${res.status}`);
  const segments = parseJson3(await res.json());
  if (!segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
  return {
    videoId, title, segments,
    trackKind: track.kind === 'asr' ? 'auto' : 'uploaded',
    language: track.languageCode,
  };
}
```

- [ ] **步骤 4：测试通过 → Commit**

```bash
git add -A && git commit -m "feat: youtube caption track extraction and json3 parsing"
```

---

### 任务 4：B站字幕解析与抓取

**文件：**
- 创建：`lib/extractors/bilibili.ts`
- 测试：`tests/bilibili.test.ts`

- [ ] **步骤 1：写失败测试**

```ts
// tests/bilibili.test.ts
import { describe, it, expect, vi } from 'vitest';
import { extractBvid, parseBilibiliSubtitle, normalizeSubUrl, fetchBilibiliTranscript } from '../lib/extractors/bilibili';
import { VideoSummaryError } from '../lib/types';

it('extractBvid from url', () => {
  expect(extractBvid('https://www.bilibili.com/video/BV1xx411c7mD?p=2')).toBe('BV1xx411c7mD');
  expect(extractBvid('https://example.com')).toBeNull();
});

it('parseBilibiliSubtitle maps body', () => {
  const segs = parseBilibiliSubtitle({ body: [{ from: 1.5, to: 3, content: '第一句' }, { from: 3, to: 5, content: '' }] });
  expect(segs).toEqual([{ start: 1.5, duration: 1.5, text: '第一句' }]);
});

it('normalizeSubUrl handles protocol-relative', () => {
  expect(normalizeSubUrl('//aisubtitle.hdslb.com/x.json')).toBe('https://aisubtitle.hdslb.com/x.json');
  expect(normalizeSubUrl('http://a/b.json')).toBe('http://a/b.json');
});

it('fetchBilibiliTranscript: no subtitles → NO_CAPTIONS', async () => {
  const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) }));
  await expect(fetchBilibiliTranscript('BV1', 123, fetcher as any))
    .rejects.toMatchObject({ code: 'NO_CAPTIONS' });
});

it('fetchBilibiliTranscript: happy path', async () => {
  const player = { code: 0, data: { title: 'T', subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: '//a/b.json' }] } } };
  const sub = { body: [{ from: 0, to: 2, content: 'hi' }] };
  const fetcher = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => player })
    .mockResolvedValueOnce({ ok: true, json: async () => sub });
  const t = await fetchBilibiliTranscript('BV1', 42, fetcher as any);
  expect(t.videoId).toBe('BV1');
  expect(t.segments[0].text).toBe('hi');
  expect(fetcher.mock.calls[1][0]).toBe('https://a/b.json');
});
```

- [ ] **步骤 2：运行确认失败** → FAIL。

- [ ] **步骤 3：实现**

```ts
// lib/extractors/bilibili.ts
import { TranscriptResult, TranscriptSegment, VideoSummaryError } from '../types';

export function extractBvid(url: string): string | null {
  return url.match(/bilibili\.com\/video\/(BV[\w]+)/)?.[1] ?? null;
}

export function parseBilibiliSubtitle(j: any): TranscriptSegment[] {
  return (j?.body ?? [])
    .map((b: any) => ({ start: Number(b.from) || 0, duration: (Number(b.to) || 0) - (Number(b.from) || 0), text: String(b.content ?? '').trim() }))
    .filter((s: TranscriptSegment) => s.text);
}

export function normalizeSubUrl(u: string): string {
  return u.startsWith('//') ? `https:${u}` : u;
}

export async function fetchBilibiliTranscript(
  bvid: string, cid: number, fetcher: typeof fetch = fetch,
): Promise<TranscriptResult> {
  const res = await fetcher(`https://api.bilibili.com/x/player/v2?bvid=${bvid}&cid=${cid}`, { credentials: 'include' });
  if (!res.ok) throw new VideoSummaryError('FETCH_FAILED', `player/v2 ${res.status}`);
  const j = await res.json();
  if (j?.code === -101) throw new VideoSummaryError('NEED_LOGIN', '请登录 B 站后重试');
  if (j?.code !== 0) throw new VideoSummaryError('FETCH_FAILED', `player/v2 code=${j?.code}`);
  const subs: any[] = j?.data?.subtitle?.subtitles ?? [];
  if (!subs.length) throw new VideoSummaryError('NO_CAPTIONS', '该视频暂无字幕，暂不支持');
  const subRes = await fetcher(normalizeSubUrl(subs[0].subtitle_url), { credentials: 'include' });
  if (!subRes.ok) throw new VideoSummaryError('FETCH_FAILED', `字幕请求失败 ${subRes.status}`);
  const segments = parseBilibiliSubtitle(await subRes.json());
  if (!segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
  return { videoId: bvid, title: j?.data?.title ?? '', trackKind: 'uploaded', language: subs[0].lan, segments };
}
```

- [ ] **步骤 4：测试通过 → Commit**

```bash
git add -A && git commit -m "feat: bilibili subtitle extraction"
```

---

### 任务 5：字幕格式化与切块

**文件：**
- 创建：`lib/summarize/transcript.ts`
- 测试：`tests/transcript.test.ts`

- [ ] **步骤 1：写失败测试**

```ts
// tests/transcript.test.ts
import { describe, it, expect } from 'vitest';
import { fmtTs, formatSegments, chunkSegments, CHUNK_MAX, SINGLE_CALL_MAX } from '../lib/summarize/transcript';
import type { TranscriptSegment } from '../lib/types';

const seg = (start: number, text: string): TranscriptSegment => ({ start, duration: 1, text });

describe('fmtTs', () => {
  it('formats mm:ss and h:mm:ss', () => {
    expect(fmtTs(83)).toBe('1:23');
    expect(fmtTs(3723)).toBe('1:02:03');
  });
});

describe('formatSegments', () => {
  it('prefixes each line with timestamp', () => {
    expect(formatSegments([seg(0, 'a'), seg(61, 'b')])).toBe('[0:00] a\n[1:01] b');
  });
});

describe('chunkSegments', () => {
  it('single chunk when small', () => {
    const chunks = chunkSegments([seg(0, 'a'), seg(5, 'b')], 100);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].start).toBe(0);
  });
  it('splits at segment boundary preserving order', () => {
    const segs = Array.from({ length: 10 }, (_, i) => seg(i * 60, 'x'.repeat(50)));
    const chunks = chunkSegments(segs, 200); // 每行 ~62 字符 → 每块 3 段
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks.every(c => c.text.length <= 200)).toBe(true);
    expect(chunks[1].start).toBe(180);
  });
  it('exports sane limits', () => {
    expect(SINGLE_CALL_MAX).toBeGreaterThan(CHUNK_MAX);
  });
});
```

- [ ] **步骤 2：运行确认失败** → FAIL。

- [ ] **步骤 3：实现**

```ts
// lib/summarize/transcript.ts
import type { TranscriptSegment } from '../types';

export const SINGLE_CALL_MAX = 80_000; // 字符数低于此值单次调用
export const CHUNK_MAX = 24_000;       // map-reduce 每块字符上限

export interface TranscriptChunk { start: number; text: string }

export function fmtTs(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60), h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0'), ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

export function formatSegments(segs: TranscriptSegment[]): string {
  return segs.map(s => `[${fmtTs(s.start)}] ${s.text}`).join('\n');
}

export function chunkSegments(segs: TranscriptSegment[], maxChars = CHUNK_MAX): TranscriptChunk[] {
  const chunks: TranscriptChunk[] = [];
  let cur: TranscriptSegment[] = [], len = 0;
  for (const s of segs) {
    const lineLen = s.text.length + 12;
    if (len + lineLen > maxChars && cur.length) {
      chunks.push({ start: cur[0].start, text: formatSegments(cur) });
      cur = []; len = 0;
    }
    cur.push(s); len += lineLen;
  }
  if (cur.length) chunks.push({ start: cur[0].start, text: formatSegments(cur) });
  return chunks;
}
```

- [ ] **步骤 4：测试通过 → Commit**

```bash
git add -A && git commit -m "feat: transcript formatting and chunking"
```

---

### 任务 6：Prompt 构建 + 输出解析

**文件：**
- 创建：`lib/summarize/prompt.ts`
- 创建：`lib/summarize/parse.ts`
- 测试：`tests/prompt.test.ts`、`tests/parse.test.ts`

- [ ] **步骤 1：写失败测试**

```ts
// tests/prompt.test.ts
import { describe, it, expect } from 'vitest';
import { buildFinalPrompt, buildNotesPrompt, buildReducePrompt, buildRepairPrompt } from '../lib/summarize/prompt';

describe('prompts', () => {
  it('final prompt includes schema keys, language and timestamps rule', () => {
    const p = buildFinalPrompt('[0:01] hello', 'zh');
    expect(p.system).toContain('tldr');
    expect(p.system).toContain('chapters');
    expect(p.user).toContain('[0:01] hello');
    expect(p.system + p.user).toMatch(/中文/);
  });
  it('english language request', () => {
    expect(buildFinalPrompt('x', 'en').system).toMatch(/English/);
  });
  it('notes prompt marks chunk index', () => {
    const p = buildNotesPrompt('chunk text', 2, 5);
    expect(p.user).toContain('2/5');
  });
  it('reduce prompt embeds notes', () => {
    expect(buildReducePrompt('NOTE_A', 'zh').user).toContain('NOTE_A');
  });
  it('repair prompt embeds broken output', () => {
    expect(buildRepairPrompt('BROKEN').user).toContain('BROKEN');
  });
});
```

```ts
// tests/parse.test.ts
import { describe, it, expect } from 'vitest';
import { parseSummaryJson, snapChapters } from '../lib/summarize/parse';

const valid = JSON.stringify({
  tldr: 'T', keyPoints: ['a', 'b'],
  chapters: [{ ts: 90, title: 'c1', summary: 's1' }],
});

describe('parseSummaryJson', () => {
  it('parses plain json', () => {
    const s = parseSummaryJson(valid);
    expect(s.tldr).toBe('T');
    expect(s.chapters[0].ts).toBe(90);
  });
  it('strips markdown fences', () => {
    expect(parseSummaryJson('```json\n' + valid + '\n```').keyPoints).toEqual(['a', 'b']);
  });
  it('tolerates missing fields', () => {
    expect(parseSummaryJson('{}')).toEqual({ tldr: '', keyPoints: [], chapters: [] });
  });
  it('throws on garbage', () => {
    expect(() => parseSummaryJson('not json')).toThrow();
  });
});

describe('snapChapters', () => {
  it('snaps ts to nearest segment start', () => {
    const segs = [{ start: 0, duration: 1, text: '' }, { start: 60, duration: 1, text: '' }, { start: 120, duration: 1, text: '' }];
    const s = snapChapters({ tldr: '', keyPoints: [], chapters: [{ ts: 91, title: 'x', summary: '' }] }, segs);
    expect(s.chapters[0].ts).toBe(120);
  });
});
```

- [ ] **步骤 2：运行确认失败** → FAIL。

- [ ] **步骤 3：实现**

```ts
// lib/summarize/prompt.ts
import type { Prompt } from '../types';
import type { TranscriptChunk } from './transcript';

const SCHEMA = `严格只输出 JSON（不要 markdown 代码块），结构：
{"tldr":"一句话总结","keyPoints":["要点"],"chapters":[{"ts":123,"title":"章节标题","summary":"该章节要点"}]}
chapters.ts 必须是字幕中出现的时间点（秒数）。`;

const LANG = { zh: '请用中文输出所有文本。', en: 'Write all output in English.' };

export function buildFinalPrompt(transcript: string, lang: 'zh' | 'en'): Prompt {
  return {
    system: `你是视频内容总结助手。用户给你带 [mm:ss] 时间戳的视频字幕。
${LANG[lang]}
${SCHEMA}`,
    user: `以下是完整字幕：\n${transcript}`,
  };
}

export function buildNotesPrompt(chunk: TranscriptChunk | string, index: number, total: number): Prompt {
  const text = typeof chunk === 'string' ? chunk : chunk.text;
  return {
    system: `你是视频内容笔记助手。提取该段字幕的关键信息，保留重要时间点 [mm:ss]。${LANG.zh} 输出要点列表（纯文本，不用 JSON）。`,
    user: `这是第 ${index}/${total} 段字幕：\n${text}`,
  };
}

export function buildReducePrompt(notes: string, lang: 'zh' | 'en'): Prompt {
  return {
    system: `你是视频内容总结助手。用户给你一份按时间顺序的多段视频笔记。
${LANG[lang]}
${SCHEMA}`,
    user: `以下是分段笔记，请合并为最终总结：\n${notes}`,
  };
}

export function buildRepairPrompt(broken: string): Prompt {
  return {
    system: `把用户给出的内容修复为合法 JSON 并输出，不得改变含义。${SCHEMA.replace('严格只输出 JSON（不要 markdown 代码块），结构：', '目标结构：')}`,
    user: broken,
  };
}
```

```ts
// lib/summarize/parse.ts
import type { Chapter, Summary, TranscriptSegment } from '../types';

export function parseSummaryJson(raw: string): Summary {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const j = JSON.parse(cleaned);
  const chapters: Chapter[] = (Array.isArray(j.chapters) ? j.chapters : []).map((c: any) => ({
    ts: Number(c.ts) || 0,
    title: String(c.title ?? ''),
    summary: String(c.summary ?? ''),
  }));
  return {
    tldr: String(j.tldr ?? ''),
    keyPoints: (Array.isArray(j.keyPoints) ? j.keyPoints : []).map(String),
    chapters,
  };
}

export function snapChapters(s: Summary, segs: TranscriptSegment[]): Summary {
  const starts = segs.map(x => x.start);
  if (!starts.length) return s;
  const snap = (t: number) => starts.reduce((a, b) => (Math.abs(b - t) < Math.abs(a - t) ? b : a));
  return { ...s, chapters: s.chapters.map(c => ({ ...c, ts: snap(c.ts) })) };
}
```

- [ ] **步骤 4：测试通过 → Commit**

```bash
git add -A && git commit -m "feat: summary prompts and output parsing"
```

---

### 任务 7：总结编排（单次 / map-reduce / 重试 / 降级）

**文件：**
- 创建：`lib/summarize/index.ts`
- 测试：`tests/summarize.test.ts`

- [ ] **步骤 1：写失败测试（用假 provider）**

```ts
// tests/summarize.test.ts
import { describe, it, expect, vi } from 'vitest';
import { summarizeTranscript } from '../lib/summarize';
import type { LLMProvider, TranscriptResult } from '../lib/types';

const provider = (fn: (user: string) => string): LLMProvider => ({
  id: 'fake', isAvailable: async () => true,
  complete: vi.fn(async ({ user }) => fn(user)),
});

const t = (len: number): TranscriptResult => ({
  videoId: 'v', title: 't', trackKind: 'auto',
  segments: Array.from({ length: len }, (_, i) => ({ start: i * 5, duration: 5, text: 'word '.repeat(20) })),
});

const okJson = JSON.stringify({ tldr: 'T', keyPoints: ['k'], chapters: [{ ts: 0, title: 'c', summary: 's' }] });

describe('summarizeTranscript', () => {
  it('single call for short transcript', async () => {
    const p = provider(() => okJson);
    const s = await summarizeTranscript(p, t(5), 'zh');
    expect(s.tldr).toBe('T');
    expect(p.complete).toHaveBeenCalledTimes(1);
  });

  it('map-reduce for long transcript', async () => {
    const p = provider(u => (u.includes('分段笔记') ? okJson : 'note text'));
    // 用极小阈值强制走 map-reduce 路径
    const s = await summarizeTranscript(p, t(50), 'zh', { singleCallMax: 100, chunkMax: 500 });
    expect(s.tldr).toBe('T');
    expect((p.complete as any).mock.calls.length).toBeGreaterThan(2); // notes + reduce
  });

  it('retries once on bad json then succeeds', async () => {
    let n = 0;
    const p = provider(() => (++n === 1 ? 'garbage' : okJson));
    const s = await summarizeTranscript(p, t(5), 'zh');
    expect(s.tldr).toBe('T');
    expect(p.complete).toHaveBeenCalledTimes(2);
  });

  it('degrades to rawText after double failure', async () => {
    const p = provider(() => 'still not json');
    const s = await summarizeTranscript(p, t(5), 'zh');
    expect(s.rawText).toBe('still not json');
  });
});
```

- [ ] **步骤 2：运行确认失败** → FAIL。

- [ ] **步骤 3：实现**

```ts
// lib/summarize/index.ts
import type { LLMProvider, Prompt, Summary, TranscriptResult, TranscriptSegment } from '../types';
import { VideoSummaryError } from '../types';
import { CHUNK_MAX, SINGLE_CALL_MAX, chunkSegments, formatSegments } from './transcript';
import { buildFinalPrompt, buildNotesPrompt, buildReducePrompt, buildRepairPrompt } from './prompt';
import { parseSummaryJson, snapChapters } from './parse';

interface Limits { singleCallMax: number; chunkMax: number }
const DEFAULT_LIMITS: Limits = { singleCallMax: SINGLE_CALL_MAX, chunkMax: CHUNK_MAX };

export async function summarizeTranscript(
  provider: LLMProvider, t: TranscriptResult, lang: 'zh' | 'en', limits: Partial<Limits> = {},
): Promise<Summary> {
  const { singleCallMax, chunkMax } = { ...DEFAULT_LIMITS, ...limits };
  // 空字幕防御
  if (!t.segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
  const full = formatSegments(t.segments);
  const chunks = full.length <= singleCallMax ? [] : chunkSegments(t.segments, chunkMax);
  // 短字幕或仅产出一块时，直接单次调用
  if (chunks.length <= 1) {
    return callAndParse(provider, buildFinalPrompt(full, lang), t.segments, lang);
  }
  const notes: string[] = [];
  for (const [i, c] of chunks.entries()) {
    notes.push(await provider.complete(buildNotesPrompt(c, i + 1, chunks.length, lang)));
  }
  return callAndParse(provider, buildReducePrompt(notes.join('\n\n'), lang), t.segments, lang);
}

async function callAndParse(provider: LLMProvider, prompt: Prompt, segs: TranscriptSegment[], lang: 'zh' | 'en'): Promise<Summary> {
  const degraded: Summary = { tldr: '', keyPoints: [], chapters: [], rawText: '' };
  const raw = await provider.complete(prompt);
  degraded.rawText = raw;
  try {
    return snapChapters(parseSummaryJson(raw), segs);
  } catch {
    try {
      const raw2 = await provider.complete(buildRepairPrompt(raw, lang));
      return snapChapters(parseSummaryJson(raw2), segs);
    } catch {
      return degraded; // repair 输出非法或 repair 调用本身失败，都降级为 rawText
    }
  }
}
```

- [ ] **步骤 4：测试通过 → Commit**

```bash
git add -A && git commit -m "feat: summarize orchestration with map-reduce and repair retry"
```

---

### 任务 8：OpenAI 兼容 Provider（BYOK）

**文件：**
- 创建：`lib/llm/provider.ts`、`lib/llm/openai-compat.ts`
- 测试：`tests/openai-compat.test.ts`

- [ ] **步骤 1：写失败测试**

```ts
// tests/openai-compat.test.ts
import { describe, it, expect, vi } from 'vitest';
import { OpenAICompatProvider } from '../lib/llm/openai-compat';

const cfg = { endpoint: 'https://api.deepseek.com', apiKey: 'k', model: 'deepseek-chat' };

describe('OpenAICompatProvider', () => {
  it('isAvailable requires all fields', async () => {
    expect(await new OpenAICompatProvider(cfg).isAvailable()).toBe(true);
    expect(await new OpenAICompatProvider({ ...cfg, apiKey: '' }).isAvailable()).toBe(false);
  });

  it('posts chat completions and returns content', async () => {
    const fetcher = vi.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'S' } }] }),
    }));
    const p = new OpenAICompatProvider(cfg, fetcher as any);
    expect(await p.complete({ system: 'sys', user: 'u' })).toBe('S');
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://api.deepseek.com/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer k');
    expect(JSON.parse(init.body).messages).toEqual([{ role: 'system', content: 'sys' }, { role: 'user', content: 'u' }]);
  });

  it('throws LLM_FAILED on non-2xx', async () => {
    const fetcher = vi.fn(async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }));
    await expect(new OpenAICompatProvider(cfg, fetcher as any).complete({ system: '', user: '' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });

  it('throws LLM_FAILED on empty content', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ choices: [] }) }));
    await expect(new OpenAICompatProvider(cfg, fetcher as any).complete({ system: '', user: '' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });
});
```

- [ ] **步骤 2：运行确认失败** → FAIL。

- [ ] **步骤 3：实现**

```ts
// lib/llm/provider.ts
export type { LLMProvider, Prompt } from '../types';
```

```ts
// lib/llm/openai-compat.ts
import type { LLMProvider, Prompt } from '../types';
import { VideoSummaryError } from '../types';

export class OpenAICompatProvider implements LLMProvider {
  readonly id = 'byok';
  constructor(
    private cfg: { endpoint: string; apiKey: string; model: string },
    private fetcher: typeof fetch = fetch,
  ) {}
  async isAvailable() {
    return !!(this.cfg.endpoint && this.cfg.apiKey && this.cfg.model);
  }
  async complete({ system, user }: Prompt): Promise<string> {
    const url = `${this.cfg.endpoint.replace(/\/+$/, '')}/chat/completions`;
    let res: Response;
    try {
      res = await this.fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
        body: JSON.stringify({
          model: this.cfg.model,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          temperature: 0.3, stream: false,
        }),
        signal: AbortSignal.timeout(60_000), // 60s 超时，AbortError 落入下方 catch
      });
    } catch (e) {
      if (e instanceof VideoSummaryError) throw e;
      throw new VideoSummaryError('LLM_FAILED', `LLM 网络请求失败: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 200);
      } catch { /* 读取错误体失败不影响主错误 */ }
      throw new VideoSummaryError('LLM_FAILED', `LLM 请求失败 ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    let j: any;
    try {
      j = await res.json();
    } catch {
      throw new VideoSummaryError('LLM_FAILED', 'LLM 响应解析失败');
    }
    const text = j?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text) throw new VideoSummaryError('LLM_FAILED', '模型返回为空');
    return text;
  }
}
```

- [ ] **步骤 4：测试通过 → Commit**

```bash
git add -A && git commit -m "feat: OpenAI-compatible BYOK provider"
```

---

### 任务 9：Gemini Nano Provider + offscreen 执行环境

**文件：**
- 创建：`lib/llm/gemini-nano.ts`
- 创建：`entrypoints/offscreen/index.html`
- 创建：`entrypoints/offscreen/nano.ts`
- 测试：`tests/gemini-nano.test.ts`

背景：`LanguageModel`（Prompt API）在 service worker 中可用性不确定 → 统一在 offscreen document 中执行，worker 侧为消息客户端。

- [ ] **步骤 1：写失败测试（nano session 逻辑注入假 LanguageModel）**

```ts
// tests/gemini-nano.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GeminiNanoProvider, nanoAvailability, nanoComplete, createOffscreenSender } from '../lib/llm/gemini-nano';
import { VideoSummaryError } from '../lib/types';

describe('nano core (injected LM)', () => {
  it('unavailable when API missing', async () => {
    expect(await nanoAvailability(undefined)).toBe('unavailable');
  });
  it('passes through availability', async () => {
    const LM = { availability: async () => 'readily' };
    expect(await nanoAvailability(LM)).toBe('readily');
  });
  it('falls back to legacy capabilities() when availability() absent', async () => {
    const LM = { capabilities: async () => ({ available: 'after-download' }) };
    expect(await nanoAvailability(LM)).toBe('after-download');
  });
  it('complete creates session, prompts, destroys', async () => {
    const session = { prompt: vi.fn(async () => 'ANS'), destroy: vi.fn() };
    const LM = { create: vi.fn(async () => session), availability: async () => 'readily' };
    const out = await nanoComplete(LM, { system: 'S', user: 'U' });
    expect(out).toBe('ANS');
    expect(LM.create).toHaveBeenCalledWith({ initialPrompts: [{ role: 'system', content: 'S' }] });
    expect(session.prompt).toHaveBeenCalledWith('U');
    expect(session.destroy).toHaveBeenCalled();
  });
  // 以及：legacy systemPrompt 分支、prompt 拒绝仍 destroy、destroy 拒绝被吞、
  // session=null 不掩盖原错、LM 缺失抛 LLM_FAILED
});

// provider 层注入 sender：isAvailable 状态映射、complete 载荷/空文本/通道异常归 LLM_FAILED、
// res.code 还原 VideoSummaryError、unavailable/send 失败时 send.close() 关闭文档
// createOffscreenSender 注入 { sendMessage, closeDocument, retryDelays, timeoutMs }：
// 连接错误（Receiving end does not exist）按 retryDelays 重试至成功/耗尽、
// 业务错误不重试、永不 resolve → LLM_FAILED 超时 + closeDocument 复位
```

- [ ] **步骤 2：运行确认失败** → FAIL。

- [ ] **步骤 3：实现 nano 核心 + worker 侧客户端 + offscreen entrypoint**

```ts
// lib/llm/gemini-nano.ts
import { browser } from 'wxt/browser';
import type { ErrorCode, LLMProvider, Prompt } from '../types';
import { VideoSummaryError } from '../types';

// —— 纯逻辑（offscreen document 内执行；注入 LM 便于测试）——
// Chrome 内置 Gemini Nano（Prompt API）在 service worker 中可用性不确定，
// 统一在 offscreen document（entrypoints/offscreen/nano.ts）中运行，worker 侧只做消息中继。

// Prompt API 在 Chrome 版本间改过名：
//   新：LanguageModel.availability() → 状态字符串；create({ initialPrompts })
//   旧：self.ai.languageModel.capabilities() → { available }；create({ systemPrompt })
export async function nanoAvailability(LM: any): Promise<string> {
  try {
    const r = await (LM?.availability ? LM.availability() : LM?.capabilities?.());
    const v = typeof r === 'string' ? r : r?.available;
    return typeof v === 'string' ? v : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function nanoComplete(LM: any, { system, user }: Prompt): Promise<string> {
  if (!LM?.create) throw new VideoSummaryError('LLM_FAILED', 'Gemini Nano 不可用');
  // 有 availability() 的是新 API（initialPrompts）；否则按旧 API 传 systemPrompt
  const opts = LM.availability
    ? { initialPrompts: [{ role: 'system', content: system }] }
    : { systemPrompt: system };
  const session = await LM.create(opts);
  try {
    return await session.prompt(user);
  } finally {
    // destroy() 返回 Promise：不 await 时其拒绝会变 unhandled rejection；
    // session 为 null（create 返回 falsy 的边角）也不能让 TypeError 掩盖原错。
    try { await session?.destroy?.(); } catch { /* 销毁失败不影响主结果 */ }
  }
}

// —— worker 侧客户端：按需创建 offscreen document 并中继消息 ——

// 与 offscreen document 通信的信道（注入以便测试；生产实现见 createOffscreenSender）。
// close：best-effort 关闭常驻文档，探测失败 / API 不可用 / 超时复位时用；注入的伪 sender 可不提供。
export type OffscreenSender = ((kind: string, prompt?: unknown) => Promise<any>) & {
  close?: () => Promise<void>;
};

// availability() 返回值中可以继续走 complete 的状态
// （新值 available/downloadable/downloading/unavailable；旧值 readily/after-download/no）
const USABLE_STATUSES = new Set(['available', 'readily', 'downloadable', 'downloading', 'after-download']);

const ERROR_CODES = new Set<ErrorCode>(['NO_CAPTIONS', 'NEED_LOGIN', 'NO_PROVIDER', 'FETCH_FAILED', 'LLM_FAILED']);

export class GeminiNanoProvider implements LLMProvider {
  readonly id = 'nano';
  constructor(private send: OffscreenSender = createOffscreenSender()) {}

  async isAvailable(): Promise<boolean> {
    let usable = false;
    try {
      const res = await this.send('availability');
      usable = USABLE_STATUSES.has(res?.status);
    } catch {
      usable = false; // 无 offscreen 支持 / 通道异常均视为不可用
    }
    if (!usable) {
      // DOM_SCRAPING reason 下文档永久驻留：探测失败 / API 不存在时文档白建 → best-effort 关闭
      try { await this.send.close?.(); } catch { /* best-effort，忽略关闭失败 */ }
    }
    return usable;
  }

  async complete(p: Prompt): Promise<string> {
    let res: any;
    try {
      res = await this.send('complete', { system: p.system, user: p.user });
    } catch (e) {
      if (e instanceof VideoSummaryError) throw e; // sender 已归类（如超时）时不再重复包装
      // 通道层异常（offscreen 创建失败、消息端口关闭等）统一归类 LLM_FAILED
      throw new VideoSummaryError('LLM_FAILED', `Gemini Nano 调用失败: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    if (!res?.ok || typeof res.text !== 'string' || !res.text) {
      // offscreen 侧透传 VideoSummaryError.code；缺失 / 未知码时默认 LLM_FAILED
      const code: ErrorCode = ERROR_CODES.has(res?.code) ? res.code : 'LLM_FAILED';
      throw new VideoSummaryError(code, String(res?.error ?? 'Gemini Nano 调用失败').slice(0, 200));
    }
    return res.text;
  }
}

let creating: Promise<void> | null = null; // 并发调用去重，避免重复 createDocument 报错

export interface OffscreenSenderOptions {
  /** 连接类错误（offscreen 监听器尚未就绪）的重试间隔 ms；默认 [50, 100, 200]，即最多重试 3 次 */
  retryDelays?: number[];
  /** 单次消息超时 ms；Nano 端侧推理 + 模型下载较慢，默认 180_000 */
  timeoutMs?: number;
  /** 关闭 offscreen document（默认 chrome.offscreen.closeDocument）；超时复位 / 探测清理用 */
  closeDocument?: () => Promise<void>;
  /** 底层消息发送（默认 browser.runtime.sendMessage）；测试注入用 */
  sendMessage?: (msg: unknown) => Promise<any>;
}

// runtime.sendMessage 在接收端（offscreen 监听器）未就绪 / 通道关闭时的典型报错文案
function isConnectionError(e: unknown): boolean {
  const msg = String((e as Error)?.message ?? e);
  return msg.includes('Receiving end does not exist') || msg.includes('Could not establish connection');
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TIMEOUT = Symbol('nano-send-timeout'); // 与业务拒绝区分，避免误判为可重试的连接错误

// 用 runtime.sendMessage 把请求路由到 offscreen document；不存在时按需创建
export function createOffscreenSender(opts: OffscreenSenderOptions = {}): OffscreenSender {
  const retryDelays = opts.retryDelays ?? [50, 100, 200];
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const closeDocument =
    opts.closeDocument ??
    (async () => {
      const c = (globalThis as any).chrome;
      await c?.offscreen?.closeDocument?.();
    });
  const sendMessage = opts.sendMessage ?? ((msg: unknown) => browser.runtime.sendMessage(msg));

  const ensureDocumentThenSend = async (kind: string, prompt: unknown) => {
    const chromeAny = (globalThis as any).chrome;
    if (chromeAny?.offscreen?.createDocument) {
      try {
        const has = await chromeAny.offscreen.hasDocument?.();
        if (!has) {
          creating ??= chromeAny.offscreen.createDocument({
            // WXT 把 offscreen/index.html 构建为扩展根目录的 offscreen.html；
            // wxt/browser 类型里 runtime.getURL 被 Omit 掉了，走 chrome 全局取绝对 URL
            url: chromeAny.runtime?.getURL?.('offscreen.html') ?? 'offscreen.html',
            // Reason 枚举无 AI 专用值；DOM_SCRAPING 是「需要 DOM/window 上下文」的通用理由，
            // 且非 AUDIO_PLAYBACK 的 reason 不影响文档生命周期。
            reasons: ['DOM_SCRAPING'],
            justification: 'Run Gemini Nano on-device summarization (Prompt API requires a window context).',
          }).finally(() => { creating = null; });
          await creating;
        }
      } catch {
        // hasDocument 不存在 / createDocument 竞争或重复创建：忽略，继续发消息，
        // 若文档确实不存在，sendMessage 会自行报错并由调用方归类。
      }
    }
    return await sendMessage({ target: 'nano-offscreen', kind, prompt });
  };

  // 单次发送 + 超时兜底：offscreen 内 session.prompt() / LM.create() 可能挂死
  // （API 卡死、模型下载停滞），sendMessage 永远 pending → Promise.race 限时。
  const sendOnce = (kind: string, prompt: unknown) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      ensureDocumentThenSend(kind, prompt),
      new Promise<never>((_r, rej) => { timer = setTimeout(() => rej(TIMEOUT), timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
  };

  const send: OffscreenSender = async (kind, prompt) => {
    // createDocument 在文档创建时即 resolve，但 offscreen 的 module script 还没跑完
    // addListener → 紧跟的 sendMessage 会撞上连接类错误。只重试连接错误，业务错误不重试。
    for (let attempt = 0; ; attempt++) {
      try {
        return await sendOnce(kind, prompt);
      } catch (e) {
        if (e === TIMEOUT) {
          // 超时的文档可能已卡死，best-effort 关闭复位（下次调用按需重建）
          try { await closeDocument(); } catch { /* 复位失败不影响超时错误抛出 */ }
          throw new VideoSummaryError('LLM_FAILED', 'Nano 调用超时');
        }
        if (!isConnectionError(e) || attempt >= retryDelays.length) throw e;
        await sleep(retryDelays[attempt]);
      }
    }
  };

  send.close = async () => {
    try { await closeDocument(); } catch { /* best-effort */ }
  };
  return send;
}
```

```html
<!-- entrypoints/offscreen/index.html -->
<!doctype html><html><body><script type="module" src="./nano.ts"></script></body></html>
```

```ts
// entrypoints/offscreen/nano.ts
import { browser } from 'wxt/browser';
import { nanoAvailability, nanoComplete } from '../../lib/llm/gemini-nano';
import { VideoSummaryError } from '../../lib/types';

// Prompt API 全局名在 Chrome 版本间改过：新名 LanguageModel，旧名 self.ai.languageModel
const LM = () => (globalThis as any).LanguageModel ?? (globalThis as any).ai?.languageModel;

// 错误载荷：VideoSummaryError.code 跨消息边界带回，provider 侧按 code 还原错误类型
const errPayload = (e: unknown) => ({
  ok: false as const,
  error: e instanceof Error ? e.message : String(e),
  ...(e instanceof VideoSummaryError ? { code: e.code } : {}),
});

browser.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
  // 非本组件消息不同步返回 true、也不响应——避免抢占发给其它上下文的响应。
  // polyfill 类型要求监听器一致返回 true，这里实际想返回 undefined，故用 never 收窄。
  if (msg?.target !== 'nano-offscreen') return undefined as never;
  (async () => {
    try {
      if (msg.kind === 'availability') {
        return sendResponse({ status: await nanoAvailability(LM()) });
      }
      if (msg.kind === 'complete') {
        try {
          const { system = '', user = '' } = msg.prompt ?? {};
          return sendResponse({ ok: true, text: await nanoComplete(LM(), { system, user }) });
        } catch (e) {
          return sendResponse(errPayload(e));
        }
      }
      return sendResponse({ ok: false, error: 'unknown kind' });
    } catch (e) {
      sendResponse(errPayload(e));
    }
  })();
  return true; // 异步响应
});
```

- [ ] **步骤 4：测试通过 → Commit**

```bash
git add -A && git commit -m "feat: gemini nano provider via offscreen document"
```

---

### 任务 10：Provider 路由

**文件：**
- 创建：`lib/llm/router.ts`
- 测试：`tests/router.test.ts`

- [ ] **步骤 1：写失败测试**

```ts
// tests/router.test.ts
import { describe, it, expect } from 'vitest';
import { resolveProvider } from '../lib/llm/router';
import type { LLMProvider, Settings } from '../lib/types';
import { DEFAULT_SETTINGS } from '../lib/settings';

const mk = (id: string, avail: boolean): LLMProvider => ({
  id, isAvailable: async () => avail, complete: async () => '',
});
const s = (over: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, ...over });

describe('resolveProvider', () => {
  it('auto picks byok when available', async () => {
    const p = await resolveProvider(s(), { byok: mk('byok', true), nano: mk('nano', true) });
    expect(p.id).toBe('byok');
  });
  it('auto falls back to nano', async () => {
    const p = await resolveProvider(s(), { byok: mk('byok', false), nano: mk('nano', true) });
    expect(p.id).toBe('nano');
  });
  it('explicit nano mode skips byok', async () => {
    const p = await resolveProvider(s({ providerMode: 'nano' }), { byok: mk('byok', true), nano: mk('nano', true) });
    expect(p.id).toBe('nano');
  });
  it('throws NO_PROVIDER when nothing available', async () => {
    await expect(resolveProvider(s(), { byok: mk('byok', false), nano: mk('nano', false) }))
      .rejects.toMatchObject({ code: 'NO_PROVIDER' });
  });
});
```

- [ ] **步骤 2：运行确认失败** → FAIL。

- [ ] **步骤 3：实现**

```ts
// lib/llm/router.ts
import type { LLMProvider, Settings } from '../types';
import { VideoSummaryError } from '../types';
import { OpenAICompatProvider } from './openai-compat';
import { GeminiNanoProvider } from './gemini-nano';

interface Deps { byok: LLMProvider; nano: LLMProvider }

export async function resolveProvider(settings: Settings, deps?: Deps): Promise<LLMProvider> {
  const d = deps ?? {
    byok: new OpenAICompatProvider({ endpoint: settings.endpoint, apiKey: settings.apiKey, model: settings.model }),
    nano: new GeminiNanoProvider(),
  };
  if (settings.providerMode === 'byok') {
    if (await d.byok.isAvailable()) return d.byok;
    throw new VideoSummaryError('NO_PROVIDER', 'BYOK 配置不完整，请检查设置');
  }
  if (settings.providerMode === 'nano') {
    if (await d.nano.isAvailable()) return d.nano;
    throw new VideoSummaryError('NO_PROVIDER', '当前浏览器不支持内置 AI（需 Chrome 128+）');
  }
  // auto
  if (await d.byok.isAvailable()) return d.byok;
  if (await d.nano.isAvailable()) return d.nano;
  throw new VideoSummaryError('NO_PROVIDER', '未配置 API Key 且浏览器不支持内置 AI，请前往设置');
}
```

- [ ] **步骤 4：测试通过 → Commit**

```bash
git add -A && git commit -m "feat: provider router with auto fallback"
```

---

### 任务 11：可测试的编排入口 summarize-service

**文件：**
- 创建：`lib/summarize-service.ts`
- 测试：`tests/summarize-service.test.ts`

- [ ] **步骤 1：写失败测试**

```ts
// tests/summarize-service.test.ts
import { describe, it, expect, vi } from 'vitest';
import { handleSummarize } from '../lib/summarize-service';
import { fakeStorage } from './fakes';
import type { LLMProvider, TranscriptResult } from '../lib/types';

const tr: TranscriptResult = {
  videoId: 'v1', title: 'T', trackKind: 'auto',
  segments: [{ start: 0, duration: 2, text: 'hello' }],
};
const okProvider: LLMProvider = {
  id: 'byok', isAvailable: async () => true,
  complete: async () => JSON.stringify({ tldr: 'T', keyPoints: [], chapters: [{ ts: 0, title: 'c', summary: 's' }] }),
};

const deps = (over: any = {}) => ({
  fetchTranscript: vi.fn(async () => tr),
  getSettings: async () => ({ providerMode: 'auto' as const, endpoint: '', apiKey: '', model: '', summaryLanguage: 'zh' as const, panelDefaultOpen: false }),
  resolveProvider: async () => okProvider,
  storage: fakeStorage() as any,
  ...over,
});

describe('handleSummarize', () => {
  it('returns summary on happy path', async () => {
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, deps());
    expect(r.ok).toBe(true);
    expect(r.summary.tldr).toBe('T');
  });
  it('caches by source+video+provider+lang', async () => {
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    const r2 = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r2.fromCache).toBe(true);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
  });
  it('bypasses cache when regenerate', async () => {
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    await handleSummarize({ source: 'youtube', videoId: 'v1', regenerate: true }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
  });
  it('maps errors to {ok:false, code}', async () => {
    const d = deps({ fetchTranscript: async () => { const e = new Error('x'); (e as any).code = 'NO_CAPTIONS'; throw e; } });
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: false, code: 'NO_CAPTIONS' });
  });
});
```

- [ ] **步骤 2：运行确认失败** → FAIL。

- [ ] **步骤 3：实现**

```ts
// lib/summarize-service.ts
import { browser } from 'wxt/browser';
import type { Settings, Summary, TranscriptResult, VideoRef } from './types';
import { VideoSummaryError } from './types';
import { getSettings } from './settings';
import { cacheKey, getCached, setCached } from './cache';
import { resolveProvider } from './llm/router';
import { fetchYouTubeTranscript, type CaptionTrack } from './extractors/youtube';
import { fetchBilibiliTranscript } from './extractors/bilibili';
import { summarizeTranscript } from './summarize';

export interface SummarizeRequest extends VideoRef {
  regenerate?: boolean;
  tracks?: CaptionTrack[];   // YouTube: content script 已从页面收集
}
export type SummarizeResponse =
  | { ok: true; summary: Summary; fromCache?: boolean }
  | { ok: false; code: string; message: string };

export interface Deps {
  fetchTranscript: (req: SummarizeRequest, settings: Settings) => Promise<TranscriptResult>;
  getSettings: () => Promise<Settings>;
  resolveProvider: typeof resolveProvider;
  storage: Pick<typeof browser.storage.local, 'get' | 'set'>;
}

export const defaultFetchTranscript: Deps['fetchTranscript'] = async (req, settings) => {
  if (req.source === 'youtube') {
    return fetchYouTubeTranscript(req.videoId, req.title ?? '', req.tracks ?? [], settings.summaryLanguage);
  }
  if (!req.cid) throw new VideoSummaryError('FETCH_FAILED', '缺少 B站 cid');
  return fetchBilibiliTranscript(req.videoId, req.cid);
};

export async function handleSummarize(req: SummarizeRequest, deps?: Partial<Deps>): Promise<SummarizeResponse> {
  const d: Deps = {
    fetchTranscript: deps?.fetchTranscript ?? defaultFetchTranscript,
    getSettings: deps?.getSettings ?? getSettings,
    resolveProvider: deps?.resolveProvider ?? resolveProvider,
    storage: deps?.storage ?? browser.storage.local,
  };
  try {
    const settings = await d.getSettings();
    // 缓存键身份从 settings 推导（providerKeyHint），不探测 provider——
    // 缓存命中不应依赖 provider 存活（spec 5.6 "直接读缓存"）
    const hint = providerKeyHint(settings);
    const key = cacheKey({
      source: req.source, videoId: req.videoId,
      provider: hint.provider, model: hint.model, lang: settings.summaryLanguage,
    });
    if (!req.regenerate) {
      const hit = await getCached(key, d.storage);
      if (hit) return { ok: true, summary: hit, fromCache: true };
    }
    const provider = await d.resolveProvider(settings);
    const transcript = await d.fetchTranscript(req, settings);
    const summary = await summarizeTranscript(provider, transcript, settings.summaryLanguage);
    // 降级结果（rawText）可能是瞬时故障，不缓存——下次应重试
    if (!summary.rawText) await setCached(key, summary, d.storage);
    return { ok: true, summary };
  } catch (e: any) {
    const code = e instanceof VideoSummaryError ? e.code
      : (typeof e?.code === 'string' && ERROR_CODES.has(e.code) ? e.code : 'FETCH_FAILED');
    return { ok: false, code, message: String(e?.message ?? e) };
  }
}
```

- [ ] **步骤 4：测试通过 → Commit**

```bash
git add -A && git commit -m "feat: summarize service orchestration"
```

---

### 任务 12：background.ts 消息路由

**文件：**
- 创建：`entrypoints/background.ts`
- 修改：`wxt.config.ts`（如需补充 manifest，见下）

- [ ] **步骤 1：实现（薄壳，无可测逻辑）**

```ts
// entrypoints/background.ts
import { defineBackground } from 'wxt/sandbox';
import { browser } from 'wxt/browser';
import { handleSummarize, type SummarizeRequest } from '../lib/summarize-service';
import { getSettings, saveSettings } from '../lib/settings';

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
    if (msg?.target === 'nano-offscreen') return; // 交给 offscreen 文档处理
    (async () => {
      try {
        switch (msg?.type) {
          case 'SUMMARIZE':
            sendResponse(await handleSummarize(msg as SummarizeRequest));
            break;
          case 'GET_SETTINGS':
            sendResponse({ ok: true, settings: await getSettings() });
            break;
          case 'SAVE_SETTINGS':
            // 注意：permissions.request 不能在 service worker 中调用（Chrome 要求
            // 用户手势上下文的扩展页面）。origin 权限申请由 options 页在保存按钮
            // click handler 中直接调用 ensureEndpointPermission 完成。
            await saveSettings(msg.settings);
            sendResponse({ ok: true });
            break;
        }
      } catch (e: any) {
        sendResponse({ ok: false, code: 'FETCH_FAILED', message: String(e?.message ?? e) });
      }
    })();
    return true;
  });
});
```

- [ ] **步骤 2：验证构建**

```bash
npx wxt build
```

预期：`.output/chrome-mv3/` 生成成功；`manifest.json` 含 background service_worker。若 wxt 报 `offscreen` 不是合法 permission 或 optional_host_permissions 键名问题，按当前 WXT 版本 manifest 校验提示修正键名（Chrome manifest 字段为 `optional_host_permissions`）。

- [ ] **步骤 3：Commit**

```bash
git add -A && git commit -m "feat: background message router"
```

---

### 任务 13：Content Script + Shadow DOM 面板

**文件：**
- 创建：`lib/page-probe.ts`
- 创建：`lib/panel/render.ts`
- 创建：`lib/panel/panel.ts`
- 创建：`entrypoints/content.ts`
- 测试：`tests/render.test.ts`、`tests/page-probe.test.ts`

- [ ] **步骤 1：写失败测试（纯函数部分）**

```ts
// tests/render.test.ts
import { describe, it, expect } from 'vitest';
import { escapeHtml, renderChaptersHtml, renderSummaryHtml } from '../lib/panel/render';
import { fmtTs } from '../lib/summarize/transcript';

const s = { tldr: 'T', keyPoints: ['<b>x</b>'], chapters: [{ ts: 83, title: 'c', summary: 's' }] };

describe('render', () => {
  it('escapes html in user content', () => {
    expect(escapeHtml('<b>')).toBe('&lt;b&gt;');
    expect(renderSummaryHtml(s)).toContain('&lt;b&gt;');
    expect(renderSummaryHtml(s)).not.toContain('<b>x</b>');
  });
  it('chapters render data-ts and formatted time', () => {
    const html = renderChaptersHtml(s.chapters);
    expect(html).toContain('data-ts="83"');
    expect(html).toContain(fmtTs(83));
  });
});
```

```ts
// tests/page-probe.test.ts
import { describe, it, expect } from 'vitest';
import { buildProbeSource } from '../lib/page-probe';

it('probe source posts back evaluated expr', () => {
  const src = buildProbeSource('window.ytInitialPlayerResponse', 'nonce123');
  expect(src).toContain('nonce123');
  expect(src).toContain('postMessage');
  expect(src).toContain('ytInitialPlayerResponse');
});
```

- [ ] **步骤 2：运行确认失败** → FAIL。

- [ ] **步骤 3：实现 page-probe 与 render**

```ts
// lib/page-probe.ts
// content script 的隔离世界读不到页面 JS 变量（ytInitialPlayerResponse、__INITIAL_STATE__）。
// 注入 <script> 在页面世界取值，postMessage 传回。

export function buildProbeSource(expr: string, nonce: string): string {
  return `(function(){try{var r=(${expr});window.postMessage({__vsProbe:${JSON.stringify(nonce)},value:r==null?null:JSON.parse(JSON.stringify(r))},'*')}catch(e){window.postMessage({__vsProbe:${JSON.stringify(nonce)},value:null},'*')}})();`;
}

export function probePage<T>(expr: string, timeoutMs = 3000): Promise<T | null> {
  const nonce = Math.random().toString(36).slice(2);
  return new Promise(resolve => {
    const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
    const onMsg = (e: MessageEvent) => {
      if (e.source === window && e.data?.__vsProbe === nonce) { cleanup(); resolve(e.data.value); }
    };
    const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', onMsg); };
    window.addEventListener('message', onMsg);
    const el = document.createElement('script');
    el.textContent = buildProbeSource(expr, nonce);
    (document.documentElement || document.head).appendChild(el);
    el.remove();
  });
}
```

```ts
// lib/panel/render.ts
import type { Chapter, Summary } from '../types';
import { fmtTs } from '../summarize/transcript';

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function renderChaptersHtml(chapters: Chapter[]): string {
  return chapters.map(c =>
    `<button class="vs-chapter" data-ts="${c.ts}"><span class="vs-ts">${fmtTs(c.ts)}</span><b>${escapeHtml(c.title)}</b><p>${escapeHtml(c.summary)}</p></button>`
  ).join('');
}

export function renderSummaryHtml(s: Summary): string {
  if (s.rawText) return `<div class="vs-raw">${escapeHtml(s.rawText)}</div>`;
  return `
    <p class="vs-tldr">${escapeHtml(s.tldr)}</p>
    <ul class="vs-points">${s.keyPoints.map(k => `<li>${escapeHtml(k)}</li>`).join('')}</ul>
    <div class="vs-chapters">${renderChaptersHtml(s.chapters)}</div>`;
}
```

- [ ] **步骤 4：测试通过，继续实现 panel.ts**

```ts
// lib/panel/panel.ts
import { browser } from 'wxt/browser';
import { renderSummaryHtml, escapeHtml } from './render';
import { fmtTs } from '../summarize/transcript';

const CSS = `
:host{all:initial}.vs-fab{position:fixed;right:16px;top:120px;z-index:99999;background:#2563eb;color:#fff;border:0;border-radius:20px;padding:8px 14px;font:13px sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3)}
.vs-panel{position:fixed;right:0;top:0;bottom:0;width:340px;z-index:99998;background:#fff;color:#111;font:13px/1.6 sans-serif;box-shadow:-2px 0 12px rgba(0,0,0,.15);display:flex;flex-direction:column}
.vs-head{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid #eee;font-weight:600}
.vs-body{flex:1;overflow-y:auto;padding:12px 14px}
.vs-close{border:0;background:none;cursor:pointer;font-size:16px}
.vs-chapter{display:block;width:100%;text-align:left;border:1px solid #e5e7eb;border-radius:8px;background:#fff;padding:8px;margin:6px 0;cursor:pointer}
.vs-chapter:hover{background:#f3f4f6}
.vs-ts{color:#2563eb;font-variant-numeric:tabular-nums;margin-right:8px}
.vs-chapter p{margin:4px 0 0;color:#555}
.vs-err{color:#b91c1c}.vs-actions{padding:8px 14px;border-top:1px solid #eee;display:flex;gap:8px}
.vs-actions button{flex:1;padding:6px;border:1px solid #d1d5db;border-radius:6px;background:#fff;cursor:pointer}
`;

type State = 'idle' | 'loading' | 'done' | 'error';

export class SummaryPanel {
  private root: HTMLDivElement;
  private shadow: ShadowRoot;
  private state: State = 'idle';

  constructor(private getPayload: () => Promise<any>) {
    this.root = document.createElement('div');
    this.shadow = this.root.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    this.shadow.appendChild(style);
    document.documentElement.appendChild(this.root);
    this.renderFab();
  }

  private renderFab() {
    const btn = document.createElement('button');
    btn.className = 'vs-fab';
    btn.textContent = '总结视频';
    btn.onclick = () => { this.open(); void this.summarize(); };
    this.shadow.appendChild(btn);
  }

  private open() {
    this.shadow.querySelector('.vs-fab')?.remove();
    const p = document.createElement('div');
    p.className = 'vs-panel';
    p.innerHTML = `<div class="vs-head"><span>视频总结</span><button class="vs-close">✕</button></div>
      <div class="vs-body"></div>
      <div class="vs-actions"><button class="vs-regen">重新生成</button><button class="vs-settings">设置</button></div>`;
    this.shadow.appendChild(p);
    p.querySelector('.vs-close')!.addEventListener('click', () => { p.remove(); this.renderFab(); });
    p.querySelector('.vs-regen')!.addEventListener('click', () => void this.summarize(true));
    p.querySelector('.vs-settings')!.addEventListener('click', () => browser.runtime.sendMessage({ type: 'OPEN_OPTIONS' }).catch(() => {}));
  }

  destroy() {
    this.root.remove();
  }

  private body() { return this.shadow.querySelector('.vs-body')!; }

  async summarize(regenerate = false) {
    this.state = 'loading';
    this.body().innerHTML = '<p>正在生成总结…</p>';
    try {
      const payload = await this.getPayload();
      const res = await browser.runtime.sendMessage({ type: 'SUMMARIZE', regenerate, ...payload });
      if (res?.ok) {
        this.state = 'done';
        this.body().innerHTML = renderSummaryHtml(res.summary);
        this.body().querySelectorAll<HTMLElement>('.vs-chapter').forEach(el =>
          el.addEventListener('click', () => this.seek(Number(el.dataset.ts))));
      } else {
        this.state = 'error';
        this.body().innerHTML = `<p class="vs-err">${escapeHtml(res?.message ?? '出错了')}</p>
          ${res?.code === 'NO_PROVIDER' ? '<p><a href="#" class="vs-go-settings">前往设置 API Key</a></p>' : ''}
          <button class="vs-retry">重试</button>`;
        this.body().querySelector('.vs-retry')?.addEventListener('click', () => void this.summarize(regenerate));
        this.body().querySelector('.vs-go-settings')?.addEventListener('click', e => {
          e.preventDefault(); browser.runtime.sendMessage({ type: 'OPEN_OPTIONS' });
        });
      }
    } catch (e: any) {
      this.state = 'error';
      this.body().innerHTML = `<p class="vs-err">${escapeHtml(String(e?.message ?? e))}</p>`;
    }
  }

  private seek(ts: number) {
    const v = document.querySelector('video');
    if (v) { v.currentTime = ts; void v.play(); }
  }
}
```

- [ ] **步骤 5：实现 content.ts（页面检测 + payload 收集）**

```ts
// entrypoints/content.ts
import { defineContentScript } from 'wxt/sandbox';
import { probePage } from '../lib/page-probe';
import { extractBvid } from '../lib/extractors/bilibili';
import { getCaptionTracks } from '../lib/extractors/youtube';
import { SummaryPanel } from '../lib/panel/panel';

export default defineContentScript({
  matches: ['*://*.youtube.com/watch*', '*://*.bilibili.com/video/*'],
  main() {
    let currentVideo = '';
    let panel: SummaryPanel | null = null;

    const isYoutube = location.hostname.includes('youtube.com');

    const getPayload = async () => {
      if (isYoutube) {
        const videoId = new URLSearchParams(location.search).get('v') ?? '';
        const pr = await probePage<any>(
          'window.ytInitialPlayerResponse ?? document.querySelector("#movie_player")?.getPlayerResponse?.()'
        );
        const tracks = getCaptionTracks(pr);
        const title = pr?.videoDetails?.title ?? document.title;
        return { source: 'youtube', videoId, title, tracks };
      }
      // bilibili
      const videoId = extractBvid(location.href) ?? '';
      const init = await probePage<any>('window.__INITIAL_STATE__');
      const p = Number(new URLSearchParams(location.search).get('p') ?? '1');
      const pages: any[] = init?.videoData?.pages ?? [];
      const cid = pages[p - 1]?.cid ?? init?.videoData?.cid;
      return { source: 'bilibili', videoId, cid, title: init?.videoData?.title ?? document.title };
    };

    const check = () => {
      const key = location.href;
      if (key === currentVideo) return;
      currentVideo = key;
      const videoId = isYoutube
        ? new URLSearchParams(location.search).get('v')
        : extractBvid(location.href);
      if (videoId && !panel) {
        panel = new SummaryPanel(getPayload);
      } else if (!videoId && panel) {
        panel.destroy();
        panel = null;
      }
    };

    // SPA 导航：YouTube 有 yt-navigate-finish；B站用轮询兜底
    window.addEventListener('yt-navigate-finish', check);
    setInterval(check, 1500);
    check();
  },
});
```

说明：`OPEN_OPTIONS` 消息需在 background 补一个 case（`browser.runtime.openOptionsPage()`）——在步骤 6 一并加上。

- [ ] **步骤 6：background 补 OPEN_OPTIONS + 构建验证**

```ts
// entrypoints/background.ts 的 switch 中追加：
case 'OPEN_OPTIONS':
  await browser.runtime.openOptionsPage();
  sendResponse({ ok: true });
  break;
```

```bash
npm test && npx wxt build
```

预期：全部单测通过；构建产物 `.output/chrome-mv3/` 中 `content-scripts/` 与 `background.js` 存在。

- [ ] **步骤 7：手动冒烟 + Commit**

`chrome://extensions` → 开发者模式 → 加载 `.output/chrome-mv3`。按 §8 验收清单跑一遍（至少：YouTube 有字幕视频走通总结+跳转；B站有字幕视频走通）。

```bash
git add -A && git commit -m "feat: content script, shadow-dom panel, page probe"
```

---

### 任务 14：设置页

**文件：**
- 创建：`entrypoints/options/index.html`
- 创建：`entrypoints/options/main.ts`

- [ ] **步骤 1：实现**

```html
<!-- entrypoints/options/index.html -->
<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>视频总结 · 设置</title>
<style>
body{font:14px/1.8 sans-serif;max-width:560px;margin:32px auto;padding:0 16px;color:#111}
label{display:block;margin-top:14px;font-weight:600}
input,select{width:100%;padding:8px;margin-top:4px;border:1px solid #d1d5db;border-radius:6px;box-sizing:border-box}
fieldset{margin-top:14px;border:1px solid #e5e7eb;border-radius:8px}
button{margin-top:18px;padding:9px 20px;background:#2563eb;color:#fff;border:0;border-radius:6px;cursor:pointer}
#status{margin-left:12px;color:#059669}
.hint{color:#6b7280;font-size:12px;font-weight:400}
</style></head><body>
<h1>视频总结 · 设置</h1>
<fieldset><legend>模型来源</legend>
<label><input type="radio" name="mode" value="auto" style="width:auto"> 自动（优先自带 Key，否则用浏览器内置 AI）</label>
<label><input type="radio" name="mode" value="byok" style="width:auto"> 自带 API Key（BYOK）</label>
<label><input type="radio" name="mode" value="nano" style="width:auto"> 浏览器内置 AI（Gemini Nano，需 Chrome 128+）</label>
</fieldset>
<fieldset><legend>BYOK 配置（OpenAI 兼容协议）</legend>
<label>服务商
<select id="preset">
<option value="https://api.deepseek.com">DeepSeek</option>
<option value="https://api.openai.com">OpenAI</option>
<option value="https://generativelanguage.googleapis.com/v1beta/openai">Gemini</option>
<option value="https://api.moonshot.cn">Moonshot Kimi</option>
<option value="https://dashscope.aliyuncs.com/compatible-mode">通义千问</option>
<option value="">自定义</option>
</select></label>
<label>Endpoint <input id="endpoint" placeholder="https://api.deepseek.com"><span class="hint">不含 /chat/completions 后缀</span></label>
<label>API Key <input id="apiKey" type="password" placeholder="sk-..."><span class="hint">仅保存在本机浏览器，不会上传</span></label>
<label>模型 <input id="model" placeholder="deepseek-chat"></label>
</fieldset>
<label>总结语言
<select id="lang"><option value="zh">中文</option><option value="en">English</option></select></label>
<label><input type="checkbox" id="panelOpen" style="width:auto"> 打开视频页时自动展开面板</label>
<button id="save">保存</button><span id="status"></span>
<script type="module" src="./main.ts"></script></body></html>
```

```ts
// entrypoints/options/main.ts
import { browser } from 'wxt/browser';
import { DEFAULT_SETTINGS, ensureEndpointPermission } from '../../lib/settings';
import type { Settings } from '../../lib/types';

const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;

async function load() {
  const { settings } = await browser.runtime.sendMessage({ type: 'GET_SETTINGS' });
  const s: Settings = { ...DEFAULT_SETTINGS, ...settings };
  (document.querySelector(`input[name=mode][value=${s.providerMode}]`) as HTMLInputElement).checked = true;
  $('endpoint').value = s.endpoint;
  $('apiKey').value = s.apiKey;
  $('model').value = s.model;
  $('lang').value = s.summaryLanguage;
  ($('panelOpen') as unknown as HTMLInputElement).checked = s.panelDefaultOpen;
  const preset = $('preset') as unknown as HTMLSelectElement;
  preset.value = [...preset.options].some(o => o.value === s.endpoint) ? s.endpoint : '';
}

$('preset').addEventListener('change', () => { if ($('preset').value) $('endpoint').value = $('preset').value; });

$('save').addEventListener('click', async () => {
  const settings: Settings = {
    providerMode: (document.querySelector('input[name=mode]:checked') as HTMLInputElement).value as Settings['providerMode'],
    endpoint: $('endpoint').value.trim(),
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim(),
    summaryLanguage: $('lang').value as 'zh' | 'en',
    panelDefaultOpen: ($('panelOpen') as unknown as HTMLInputElement).checked,
  };
  // 权限申请必须在用户手势中（此处即 click handler），不能在 service worker。
  let permissionNote = '';
  if (settings.apiKey && settings.endpoint) {
    const granted = await ensureEndpointPermission(settings.endpoint);
    if (!granted) permissionNote = '（endpoint 权限未授予，BYOK 请求可能失败）';
  }
  const res = await browser.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings });
  $('status').textContent = res?.ok ? `已保存${permissionNote}` : '保存失败';
  setTimeout(() => ($('status').textContent = ''), 4000);
});

void load();
```

- [ ] **步骤 2：构建 + 手动验证设置保存/回显/权限弹窗**

```bash
npx wxt build
```

加载扩展 → 右键图标 → 选项 → 填 DeepSeek key 保存 → 重开页面确认回显；首次保存时应弹出 endpoint origin 权限请求。

- [ ] **步骤 3：Commit**

```bash
git add -A && git commit -m "feat: options page with BYOK config and permission request"
```

---

### 任务 15：验收清单 + README + 打包

**文件：**
- 创建：`README.md`
- 创建：`docs/manual-checklist.md`

- [ ] **步骤 1：写验收清单**

```markdown
<!-- docs/manual-checklist.md -->
# P1 手动验收清单
## YouTube
- [ ] 有 CC 字幕视频：总结生成、要点、章节时间戳点击跳转
- [ ] 仅自动字幕（asr）视频：可总结，标注来源 auto
- [ ] 无字幕视频：提示"该视频没有可用字幕"，不白屏
## Bilibili
- [ ] 有 CC 字幕视频（登录态）：正常总结
- [ ] 无字幕视频：提示"该视频暂无字幕，暂不支持"
- [ ] 未登录态（退出登录测试）：出现 NEED_LOGIN 时提示登录
## Provider
- [ ] BYOK DeepSeek 真实 key：成功返回
- [ ] 未配置 key 且 Chrome<128 或无 Nano：面板引导去设置
- [ ] Nano 可用环境（Chrome 128+）：auto 模式无 key 也能总结
- [ ] BYOK 保存时弹 origin 权限；拒绝后提示权限未授予
## 通用
- [ ] 同一视频二次打开：秒出（缓存），点"重新生成"重新请求
- [ ] 总结语言切换 en 后重新生成输出英文
- [ ] 长视频（>1h 字幕）走 map-reduce 不出错
- [ ] SPA 内跳转另一个视频：面板按钮仍可用
```

- [ ] **步骤 2：写 README（安装、开发、加载方式）**

要点：`npm install` → `npm run build` → `chrome://extensions` 开发者模式加载 `.output/chrome-mv3`；开发用 `npm run dev`；设置页填 BYOK 或用内置 Nano。

- [ ] **步骤 3：全量验证**

```bash
npm test && npx wxt build
```

- [ ] **步骤 4：Commit**

```bash
git add -A && git commit -m "docs: readme and manual acceptance checklist"
```

---

## 自检记录

- **规格覆盖**：spec §2.1 全部项 → YouTube(T3)+B站(T4) 字幕、总结+时间戳(T5-7)+跳转(T13)、BYOK(T8)+Nano(T9)+路由(T10)、设置页(T14)、manifest 权限(T1/T12)、缓存(T2/T11)、错误码映射(T11)。P1 不做项无对应任务（正确排除）。
- **类型一致性**：`LLMProvider.complete(Prompt)`（T2 定义）↔ T7/T8/T9 实现一致；`TranscriptResult`/`Summary`/`Chapter` 字段一致；`SummarizeRequest extends VideoRef` 使用 source/videoId/cid/title/tracks 一致；`cacheKey` 参数与调用一致。
- **已知不确定点**（实现时验证，已内置容错）：`LanguageModel` API 命名（nano.ts 已做 `ai.languageModel` 回退探测）；`chrome.offscreen` 权限名；YouTube `#movie_player.getPlayerResponse` 可用性（probePage 兜底 null → NO_CAPTIONS 错误路径）。
