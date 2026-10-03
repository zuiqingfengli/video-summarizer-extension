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
});
