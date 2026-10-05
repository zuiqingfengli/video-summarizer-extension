import { describe, it, expect, vi, afterEach } from 'vitest';
import { shareSummaryToTelegraph } from '../lib/share';
import { handleShare, handleSummarize } from '../lib/summarize-service';
import { DEFAULT_SETTINGS } from '../lib/settings';
import { fakeStorage } from './fakes';
import type { LLMProvider, Summary, TranscriptResult } from '../lib/types';

const summary: Summary = {
  tldr: '一句话',
  keyPoints: ['p1', 'p2'],
  chapters: [{ ts: 65, title: '章节A', summary: '章节内容' }],
};

const fetchOk = () => vi.fn(async (u: any, _o?: any) => {
  const us = String(u);
  if (us.includes('createAccount')) {
    return { ok: true, json: async () => ({ ok: true, result: { access_token: 'TOK1' } }) } as Response;
  }
  if (us.includes('createPage')) {
    return { ok: true, json: async () => ({ ok: true, result: { url: 'https://telegra.ph/Page-1' } }) } as Response;
  }
  return { ok: false, status: 404, json: async () => ({}) } as Response;
});

describe('shareSummaryToTelegraph', () => {
  it('首次创建账号缓存 token，createPage 返回 url', async () => {
    const f = fetchOk();
    const s = fakeStorage();
    const url = await shareSummaryToTelegraph(summary, '标题', 'https://www.youtube.com/watch?v=v1', s as any, f as any);
    expect(url).toBe('https://telegra.ph/Page-1');
    expect((await s.get('telegraphToken')).telegraphToken).toBe('TOK1');

    // 第二次调用不再建账号
    const f2 = fetchOk();
    await shareSummaryToTelegraph(summary, 'T2', '', s as any, f2 as any);
    expect(f2.mock.calls.filter(([u]: any) => String(u).includes('createAccount'))).toHaveLength(0);
  });

  it('createPage content 只含总结结构，不含 transcript/key', async () => {
    const f = fetchOk();
    await shareSummaryToTelegraph(summary, '标题', 'https://www.youtube.com/watch?v=v1', fakeStorage() as any, f as any);
    const pageCall = f.mock.calls.find(([u]: any) => String(u).includes('createPage'));
    const content = new URLSearchParams(String(pageCall![1]!.body)).get('content')!;
    const nodes = JSON.parse(content);
    expect(content).toContain('一句话');
    expect(content).toContain('p1');
    expect(content).toContain('章节A');
    expect(content).toContain('https://www.youtube.com/watch?v=v1');
    expect(JSON.stringify(nodes)).not.toContain('apiKey');
    expect(nodes.some((n: any) => n.tag === 'h3')).toBe(true);
  });

  it('rawText 降级结果也可发布', async () => {
    const f = fetchOk();
    const url = await shareSummaryToTelegraph({ tldr: '', keyPoints: [], chapters: [], rawText: '原始文本' }, 'T', '', fakeStorage() as any, f as any);
    expect(url).toContain('telegra.ph');
  });

  it('API 报错 → 抛出错误', async () => {
    const f = vi.fn(async (u: any) => String(u).includes('createAccount')
      ? ({ ok: true, json: async () => ({ ok: true, result: { access_token: 'TOK' } }) }) as Response
      : ({ ok: true, json: async () => ({ ok: false, error: 'TITLE_REQUIRED' }) }) as Response);
    await expect(shareSummaryToTelegraph(summary, 'T', '', fakeStorage() as any, f as any)).rejects.toThrow('TITLE_REQUIRED');
  });

  it('HTTP 错误 → 抛出带状态码错误', async () => {
    const f = vi.fn(async () => ({ ok: false, status: 502, json: async () => ({}) }) as Response);
    await expect(shareSummaryToTelegraph(summary, 'T', '', fakeStorage() as any, f as any)).rejects.toThrow('502');
  });
});

describe('handleShare', () => {
  afterEach(() => vi.unstubAllGlobals());

  const tr: TranscriptResult = {
    videoId: 'v1', title: '视频标题', trackKind: 'auto',
    segments: [{ start: 0, duration: 2, text: 'hello' }],
  };
  const okProvider: LLMProvider = {
    id: 'byok', isAvailable: async () => true,
    complete: async () => JSON.stringify({ tldr: 'T', keyPoints: ['k'], chapters: [] }),
  };
  const deps = (storage: any) => ({
    fetchTranscript: vi.fn(async () => tr),
    getSettings: async () => ({ ...DEFAULT_SETTINGS, endpoint: '', apiKey: '', model: '' }),
    resolveProvider: async () => okProvider,
    storage,
    canonicalize: async (r: any) => r,
  });

  it('未生成总结 → 提示先生成', async () => {
    const r = await handleShare({ source: 'youtube', videoId: 'v1' }, deps(fakeStorage()));
    expect(r).toMatchObject({ ok: false });
  });

  it('有缓存总结 → 返回 telegra.ph 链接', async () => {
    const storage = fakeStorage();
    const d = deps(storage);
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    vi.stubGlobal('fetch', fetchOk());
    const r = await handleShare({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: true, url: 'https://telegra.ph/Page-1' });
  });

  it('telegra.ph 不可达 → 错误透出', async () => {
    const storage = fakeStorage();
    const d = deps(storage);
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network'); }));
    const r = await handleShare({ source: 'youtube', videoId: 'v1' }, d);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('network');
  });
});
