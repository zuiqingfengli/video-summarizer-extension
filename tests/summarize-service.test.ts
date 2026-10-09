import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { handleSummarize, defaultFetchTranscript, handleAsk, handleGetTranscript, handleGetQaHistory, handleExport } from '../lib/summarize-service';
import { putTranscript, transcriptKey, _clearTranscriptStore } from '../lib/transcript-store';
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
  canonicalize: async (r: any) => r, // 默认恒等——单测隔离 view API 网络调用
  ...over,
});

describe('handleSummarize', () => {
  it('returns summary on happy path', async () => {
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, deps());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.summary.tldr).toBe('T');
  });
  it('caches by source+video+provider+lang', async () => {
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    const r2 = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r2).toMatchObject({ ok: true, fromCache: true });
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
  it('serves cache even when provider becomes unavailable', async () => {
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    d.resolveProvider = async () => { throw new Error('provider dead'); };
    const r2 = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r2).toMatchObject({ ok: true, fromCache: true });
  });
  it('does not cache degraded rawText summaries', async () => {
    const badProvider: LLMProvider = { id: 'byok', isAvailable: async () => true, complete: async () => 'not json at all' };
    const d = deps({ resolveProvider: async () => badProvider });
    const r1 = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r1).toMatchObject({ ok: true });
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2); // 降级结果未进缓存
  });
  it('maps unknown error codes to FETCH_FAILED', async () => {
    const d = deps({ fetchTranscript: async () => { const e = new Error('x'); (e as any).code = 'ENOTFOUND'; throw e; } });
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });
  it('bilibili pages with different cid use different cache keys', async () => {
    const d = deps();
    await handleSummarize({ source: 'bilibili', videoId: 'BV1', cid: 100 }, d);
    await handleSummarize({ source: 'bilibili', videoId: 'BV1', cid: 200 }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2); // 分 P 不串缓存
    const r = await handleSummarize({ source: 'bilibili', videoId: 'BV1', cid: 100 }, d);
    expect(r).toMatchObject({ ok: true, fromCache: true });
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
  });
  it('bilibili without cid separates cache by page index p', async () => {
    const d = deps();
    await handleSummarize({ source: 'bilibili', videoId: 'BV1', p: 1 }, d);
    await handleSummarize({ source: 'bilibili', videoId: 'BV1', p: 2 }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2); // cid 缺失也不串 P
    const r = await handleSummarize({ source: 'bilibili', videoId: 'BV1', p: 1 }, d);
    expect(r).toMatchObject({ ok: true, fromCache: true });
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
  });
  it('无 _vid 元数据的旧缓存视为不可信：删除并重新生成', async () => {
    const storage = fakeStorage();
    // 旧格式条目（无元数据）——可能是串P污染内容；测试配置下 hint=nano:nano
    await storage.set({ 'sum:youtube:v1:nano:nano:zh': { tldr: 'POISONED', keyPoints: [], chapters: [], _cachedAt: Date.now() } });
    const d = deps({ storage });
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: true });
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1); // 未命中，重新生成
    const entry = (await storage.get('sum:youtube:v1:nano:nano:zh'))['sum:youtube:v1:nano:nano:zh'];
    expect(entry.tldr).toBe('T'); // 已重写为真实总结而非旧内容
    expect(entry._vid).toBe('v1');
  });
  it('bilibili：有 _vid 但无 _sv 的条目同样不可信（修复前写入的串P内容）', async () => {
    const storage = fakeStorage();
    // 修复前的新格式条目：有 _vid 元数据但无 _sv 模式版本
    await storage.set({ 'sum:bilibili:BV1-c100:nano:nano:zh': { tldr: 'POISONED', keyPoints: [], chapters: [], _vid: 'BV1-c100', _cachedAt: Date.now() } });
    const d = deps({ storage });
    const r = await handleSummarize({ source: 'bilibili', videoId: 'BV1', cid: 100 }, d);
    expect(r).toMatchObject({ ok: true });
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
    const entry = (await storage.get('sum:bilibili:BV1-c100:nano:nano:zh'))['sum:bilibili:BV1-c100:nano:nano:zh'];
    expect(entry.tldr).toBe('T');
    expect(entry._sv).toBe(5); // 重写为新版本
  });
  it('youtube：有 _vid 的条目仍正常命中（不波及无辜缓存）', async () => {
    const storage = fakeStorage();
    await storage.set({ 'sum:youtube:v1:nano:nano:zh': { tldr: 'GOOD', keyPoints: [], chapters: [], _vid: 'v1', _cachedAt: Date.now() } });
    const d = deps({ storage });
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: true, fromCache: true });
    expect(d.fetchTranscript).not.toHaveBeenCalled();
  });
  it('bilibili：脏 cid 经 canonicalize 重写为权威值 → 不命中别的分P缓存', async () => {
    const storage = fakeStorage();
    // offer 分P 的缓存已存在——脏 cid 若进缓存键会把它当命中串过来
    await storage.set({ 'sum:bilibili:BV1-c999:nano:nano:zh': { tldr: 'OFFER内容', keyPoints: [], chapters: [], _vid: 'BV1-c999', _sv: 5, _cachedAt: Date.now() } });
    const canonicalize = vi.fn(async (r: any) =>
      r.source === 'bilibili' ? { ...r, cid: 42, p: 1 } : r);
    const d = deps({ storage, canonicalize });
    const r = await handleSummarize({ source: 'bilibili', videoId: 'BV1', cid: 999, p: 1 }, d);
    expect(r).toMatchObject({ ok: true });
    // 不命中 BV1-c999 的污染条目——重新生成
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
    expect(canonicalize).toHaveBeenCalled();
    // 缓存键用规范化后的 c42
    const all = await storage.get(null);
    expect(Object.keys(all).some(k => k.includes('BV1-c42'))).toBe(true);
  });
  it('customPrompt 并入缓存键——改 prompt 不再命中旧要求的总结', async () => {
    const storage = fakeStorage();
    const mkSettings = (customPrompt: string) => async () => ({
      providerMode: 'auto' as const, endpoint: '', apiKey: '', model: '',
      summaryLanguage: 'zh' as const, panelDefaultOpen: false, customPrompt,
    });
    const d = deps({ storage, getSettings: mkSettings('简短一点') });
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    d.getSettings = mkSettings('详细一点'); // 改了自定义要求 → 不同键，重新生成
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
    // 回到原 prompt → 各自命中自己的缓存条目
    d.getSettings = mkSettings('简短一点');
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: true, fromCache: true });
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
    // 纯空白 prompt 规范化后等价于未设置（trim 为空 → 无盐）——写到无盐键，首次仍 miss
    d.getSettings = mkSettings('  ');
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(3);
  });

  it('pickedTrack 并入缓存键——手动切轨不命中另一轨的总结', async () => {
    const storage = fakeStorage();
    const d = deps({ storage });
    const zh = { baseUrl: 'u1', languageCode: 'zh' };
    const en = { baseUrl: 'u2', languageCode: 'en' };
    await handleSummarize({ source: 'youtube', videoId: 'v1', pickedTrack: zh }, d);
    await handleSummarize({ source: 'youtube', videoId: 'v1', pickedTrack: en }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1', pickedTrack: zh }, d);
    expect(r).toMatchObject({ ok: true, fromCache: true });
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
    const keys = Object.keys(await storage.get(null)).filter(k => k.startsWith('sum:'));
    expect(keys.some(k => k.includes('~tzh') || k.includes('~zh'))).toBe(true);
    expect(keys.some(k => k.includes('en'))).toBe(true);
  });

  it('同语言 asr 轨与上传轨也分键（kind=asr 参与轨身份）', async () => {
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1', pickedTrack: { baseUrl: 'u1', languageCode: 'en' } }, d);
    await handleSummarize({ source: 'youtube', videoId: 'v1', pickedTrack: { baseUrl: 'u2', languageCode: 'en', kind: 'asr' } }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
  });

  it('provider 实际兜底为 nano → 写 nano 键而非 hint 的 byok 键（可自愈）', async () => {
    const storage = fakeStorage();
    const nanoProvider: LLMProvider = {
      id: 'nano', isAvailable: async () => true,
      complete: async () => JSON.stringify({ tldr: 'NANO产', keyPoints: [], chapters: [{ ts: 0, title: 'c', summary: 's' }] }),
    };
    const d = deps({
      storage,
      getSettings: async () => ({ providerMode: 'auto' as const, endpoint: 'https://api.deepseek.com', apiKey: 'k', model: 'deepseek-chat', summaryLanguage: 'zh' as const, panelDefaultOpen: false }),
      resolveProvider: async () => nanoProvider, // BYOK 当机 → nano 兜底
    });
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: true });
    const all = await storage.get(null);
    // Nano 产的总结必须写 nano 键——写进 byok 键会钉死：BYOK 恢复后也永远命中它
    expect(Object.keys(all).some(k => k.includes('byok@'))).toBe(false);
    expect((all['sum:youtube:v1:nano:nano:zh'] as any)?.tldr).toBe('NANO产');
    // 再次请求：resolve 仍是 nano → 命中 nano 键复用，不重复生成
    const r2 = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r2).toMatchObject({ ok: true, fromCache: true });
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
  });
});

  it('缓存值附带历史页元数据（_title/_source/_vid/_url）', async () => {
    const storage = fakeStorage();
    const d = deps({ storage });
    await handleSummarize({ source: 'bilibili', videoId: 'BV1', cid: 42, p: 2, title: 'P2标题' }, d);
    const all = await storage.get(null);
    const entry = Object.values(all).find((v: any) => v?._vid === 'BV1-c42') as any;
    expect(entry._title).toBe('T'); // transcript.title 优先于 req.title
    expect(entry._source).toBe('bilibili');
    expect(entry._url).toBe('https://www.bilibili.com/video/BV1?p=2');
  });

describe('defaultFetchTranscript', () => {
  afterEach(() => vi.unstubAllGlobals());

  const settings = { providerMode: 'auto', endpoint: '', apiKey: '', model: '', summaryLanguage: 'zh', panelDefaultOpen: false } as any;

  it('youtube: uses in-page segments without network', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const t = await defaultFetchTranscript({
      source: 'youtube', videoId: 'abc', title: 'T', trackKind: 'auto', language: 'en',
      segments: [{ start: 0, duration: 1, text: 'hello' }, { start: 1, duration: 1, text: '' }, { start: '2' as any, duration: 1, text: 'world' }],
    }, settings);
    expect(t.segments).toHaveLength(2);
    expect(t.trackKind).toBe('auto');
    expect(t.language).toBe('en');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('youtube: empty in-page segments fall back to tracks fetch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'hi' }] }] }),
    })));
    const t = await defaultFetchTranscript({
      source: 'youtube', videoId: 'abc', title: 'T', segments: [],
      tracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=abc', languageCode: 'en' }],
    }, settings);
    expect(t.segments).toHaveLength(1);
  });

  it('resolves cid via view api when req.cid missing', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      if (url.includes('/web-interface/view')) {
        return { ok: true, json: async () => ({ code: 0, data: { pages: [{ cid: 11 }, { cid: 22 }] } }) } as any;
      }
      if (url.includes('/x/player/v2')) {
        expect(url).toContain('cid=22');
        return { ok: true, json: async () => ({ code: 0, data: { title: 'T', subtitle: { subtitles: [{ lan: 'zh', subtitle_url: '//a/s.json' }] } } }) } as any;
      }
      return { ok: true, json: async () => ({ body: [{ from: 0, to: 1, content: 'hi' }] }) } as any;
    }));
    const settings = { providerMode: 'auto', endpoint: '', apiKey: '', model: '', summaryLanguage: 'zh', panelDefaultOpen: false } as any;
    const t = await defaultFetchTranscript({ source: 'bilibili', videoId: 'BV9', p: 2 }, settings);
    expect(t.segments).toHaveLength(1);
    expect(urls[0]).toContain('/web-interface/view?bvid=BV9');
  });
});

describe('handleGetTranscript（字幕 tab）', () => {
  beforeEach(() => _clearTranscriptStore());

  it('store 命中：不回源直接返回', async () => {
    const d = deps();
    putTranscript(transcriptKey('youtube', 'v1', undefined, undefined), tr);
    const r = await handleGetTranscript({ source: 'youtube', videoId: 'v1' }, d);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.segments[0].text).toBe('hello');
    expect(d.fetchTranscript).not.toHaveBeenCalled();
  });

  it('store 未命中：回源并写回 store，二次调用不再回源', async () => {
    const d = deps();
    const r = await handleGetTranscript({ source: 'youtube', videoId: 'v1' }, d);
    expect(r.ok).toBe(true);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
    await handleGetTranscript({ source: 'youtube', videoId: 'v1' }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
  });

  it('请求携带页面侧字幕时免回源（YouTube content script 路径）', async () => {
    const d = deps();
    const r = await handleGetTranscript({ source: 'youtube', videoId: 'v1', segments: tr.segments }, d);
    expect(r.ok).toBe(true);
    expect(d.fetchTranscript).not.toHaveBeenCalled();
  });

  it('分P身份隔离：不同 cid 各自回源', async () => {
    const d = deps();
    await handleGetTranscript({ source: 'bilibili', videoId: 'BV1', cid: 100, p: 1 }, d);
    await handleGetTranscript({ source: 'bilibili', videoId: 'BV1', cid: 200, p: 2 }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
  });

  it('选轨隔离：不同 pickedTrack 各自回源，同轨命中 store', async () => {
    const d = deps();
    const zh = { baseUrl: 'u1', languageCode: 'zh' };
    await handleGetTranscript({ source: 'youtube', videoId: 'v1', pickedTrack: zh }, d);
    await handleGetTranscript({ source: 'youtube', videoId: 'v1', pickedTrack: { baseUrl: 'u2', languageCode: 'en' } }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
    await handleGetTranscript({ source: 'youtube', videoId: 'v1', pickedTrack: zh }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2); // 同轨命中转写 store
  });

  it('回源失败 → ok:false 错误码映射', async () => {
    const d = deps({ fetchTranscript: async () => { const e = new Error('x'); (e as any).code = 'NO_CAPTIONS'; throw e; } });
    const r = await handleGetTranscript({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: false, code: 'NO_CAPTIONS' });
  });
});

describe('问答历史持久化', () => {
  beforeEach(() => _clearTranscriptStore());

  const askDeps = (storage: any, over: any = {}) => deps({
    storage,
    resolveProvider: async () => ({ id: 'byok', isAvailable: async () => true, complete: async () => '这是回答' }),
    ...over,
  });

  it('回答成功后写入 qa:{vid}，GET_QA_HISTORY 可回放', async () => {
    const storage = fakeStorage();
    const d = askDeps(storage);
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: '讲了什么？' }, d);
    expect(r.ok).toBe(true);
    const rec = (await storage.get('qa:youtube:v1'))['qa:youtube:v1'];
    expect(rec.entries).toHaveLength(1);
    expect(rec.entries[0].q).toBe('讲了什么？');
    expect(rec.entries[0].a).toBe('这是回答');
    const h = await handleGetQaHistory({ source: 'youtube', videoId: 'v1' }, d);
    expect(h.ok).toBe(true);
    if (h.ok) {
      expect(h.entries).toHaveLength(1);
      expect(h.entries[0].q).toBe('讲了什么？');
    }
  });

  it('多次提问按序追加', async () => {
    const storage = fakeStorage();
    const d = askDeps(storage);
    await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q1' }, d);
    await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q2' }, d);
    const h = await handleGetQaHistory({ source: 'youtube', videoId: 'v1' }, d);
    if (h.ok) expect(h.entries.map(e => e.q)).toEqual(['q1', 'q2']);
  });

  it('分P问答历史按 cid 隔离', async () => {
    const storage = fakeStorage();
    const d = askDeps(storage);
    await handleAsk({ source: 'bilibili', videoId: 'BV1', cid: 100, p: 1, question: 'p1问题' }, d);
    const h = await handleGetQaHistory({ source: 'bilibili', videoId: 'BV1', cid: 200, p: 2 }, d);
    if (h.ok) expect(h.entries).toHaveLength(0);
  });

  it('cid 抖动读兼容：历史写在 -c{cid} 键下，读取时 cid 缺失也能找到（view API 解析兜底）', async () => {
    const storage = fakeStorage();
    // 模拟写入时 cid 提取成功 → 键形 qa:bilibili:BV1-c123
    await storage.set({ 'qa:bilibili:BV1-c123': { entries: [{ q: '历史问题', a: '历史回答', t: 1 }], _cachedAt: Date.now() } });
    // 读取时页面侧 cid 提取失败 → req 无 cid
    vi.stubGlobal('fetch', vi.fn(async (url: any) => {
      if (String(url).includes('/web-interface/view')) {
        return { ok: true, json: async () => ({ code: 0, data: { pages: [{ cid: 123 }] } }) } as any;
      }
      throw new Error('unexpected url ' + url);
    }));
    try {
      const h = await handleGetQaHistory({ source: 'bilibili', videoId: 'BV1', p: 1 }, askDeps(storage));
      expect(h.ok).toBe(true);
      if (h.ok) expect(h.entries[0]?.q).toBe('历史问题');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('cid 抖动读兼容：历史写在 -p{n} 键下，读取时带 cid 也能找到（备选键）', async () => {
    const storage = fakeStorage();
    // 模拟写入时 cid 提取失败 → 键形 qa:bilibili:BV1-p1
    await storage.set({ 'qa:bilibili:BV1-p1': { entries: [{ q: '旧问题', a: '旧回答', t: 1 }], _cachedAt: Date.now() } });
    const h = await handleGetQaHistory({ source: 'bilibili', videoId: 'BV1', cid: 123, p: 1 }, askDeps(storage));
    expect(h.ok).toBe(true);
    if (h.ok) expect(h.entries[0]?.q).toBe('旧问题');
  });

  it('失败回答不写历史', async () => {
    const storage = fakeStorage();
    const d = askDeps(storage, { resolveProvider: async () => { throw new Error('down'); } });
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q' }, d);
    expect(r.ok).toBe(false);
    expect((await storage.get('qa:youtube:v1'))['qa:youtube:v1']).toBeUndefined();
  });

  it('空问题直接拒绝且不写历史', async () => {
    const storage = fakeStorage();
    const d = askDeps(storage);
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: '  ' }, d);
    expect(r.ok).toBe(false);
    expect((await storage.get('qa:youtube:v1'))['qa:youtube:v1']).toBeUndefined();
  });
});

describe('进度 / 流式 / 自定义提示词接线', () => {
  it('progress 回调贯穿：transcript 阶段 + stream delta 透传', async () => {
    const streamProvider: LLMProvider = {
      id: 'byok', isAvailable: async () => true,
      complete: async () => 'unused',
      stream: async (_p, onDelta) => {
        onDelta('{"tldr":"T"');
        return '{"tldr":"T","keyPoints":[],"chapters":[]}';
      },
    };
    const progress = vi.fn();
    const d = deps({ resolveProvider: async () => streamProvider });
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d, progress);
    expect(r.ok).toBe(true);
    expect(progress).toHaveBeenCalledWith({ stage: 'transcript' });
    expect(progress).toHaveBeenCalledWith({ stage: 'stream', delta: '{"tldr":"T"' });
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ stage: 'reduce' }));
  });

  it('provider 无 stream → 仍走 complete，progress 只报阶段', async () => {
    const progress = vi.fn();
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d, progress);
    const stages = progress.mock.calls.map(c => c[0].stage);
    expect(stages).toContain('transcript');
    expect(stages).not.toContain('stream');
  });

  it('customPrompt 设置进入最终 prompt system', async () => {
    const capProvider: LLMProvider = {
      id: 'byok', isAvailable: async () => true,
      complete: vi.fn(async () => JSON.stringify({ tldr: 'T', keyPoints: [], chapters: [] })),
    };
    const d = deps({
      resolveProvider: async () => capProvider,
      getSettings: async () => ({
        providerMode: 'auto' as const, endpoint: '', apiKey: '', model: '',
        summaryLanguage: 'zh' as const, panelDefaultOpen: false, autoSummarize: false,
        customPrompt: '输出更精简', asrEnabled: false, asrEndpoint: '', asrApiKey: '', asrModel: '',
      }),
    });
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    const sys = (capProvider.complete as any).mock.calls[0][0].system as string;
    expect(sys).toContain('输出更精简');
  });
});

describe('handleExport（md 导出按历史索引反查）', () => {
  const mkSettings = (customPrompt: string) => async () => ({
    providerMode: 'auto' as const, endpoint: '', apiKey: '', model: '',
    summaryLanguage: 'zh' as const, panelDefaultOpen: false, customPrompt,
  });

  it('settings 变更（prompt 改了）后仍能导出已生成的总结——idx:history 反查最近一条', async () => {
    const storage = fakeStorage();
    const d = deps({ storage, getSettings: mkSettings('') });
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    // 改了 prompt → 按当前设置推导的键已不同；旧实现导出会 miss，索引反查仍能找到
    d.getSettings = mkSettings('新 prompt');
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'md' }, d);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.content).toContain('T');
  });

  it('切轨后导出走索引：找到的是该视频已生成的总结，不因键形不同而 miss', async () => {
    const storage = fakeStorage();
    const d = deps({ storage, getSettings: mkSettings('') });
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d); // 无盐总结
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'md',
      pickedTrack: { baseUrl: 'u', languageCode: 'en' } }, d);
    expect(r).toMatchObject({ ok: true });
  });

  it('没有生成过总结 → 导出提示先生成', async () => {
    const d = deps();
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'md' }, d);
    expect(r).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });
});

describe('verdict 透传', () => {
  it('verdict 字段进入 summary 并随缓存持久化', async () => {
    const vp: LLMProvider = {
      id: 'byok', isAvailable: async () => true,
      complete: async () => JSON.stringify({ verdict: '值得看：信息密度高', tldr: 'T', keyPoints: [], chapters: [] }),
    };
    const storage = fakeStorage();
    const d = deps({ resolveProvider: async () => vp, storage });
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.summary.verdict).toBe('值得看：信息密度高');
    // 测试配置下 hint=nano:nano——verdict 随总结缓存，二次打开（历史页/分享）仍可见
    const entry = (await storage.get('sum:youtube:v1:nano:nano:zh'))['sum:youtube:v1:nano:nano:zh'];
    expect(entry.verdict).toBe('值得看：信息密度高');
  });
});
