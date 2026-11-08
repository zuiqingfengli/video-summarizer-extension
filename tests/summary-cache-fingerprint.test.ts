import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleSummarize } from '../lib/summarize-service';
import { putTranscriptFor, _clearTranscriptStore } from '../lib/transcript-store';
import { fingerprintTranscript } from '../lib/content-hash';
import { fakeStorage } from './fakes';
import type { LLMProvider, TranscriptResult } from '../lib/types';

const trA: TranscriptResult = {
  videoId: 'v1', title: 'T', trackKind: 'auto',
  segments: [{ start: 0, duration: 2, text: 'hello' }, { start: 2, duration: 2, text: 'world' }],
};
// 同 videoId 但字幕被改写（换源/改字幕）——内容指纹应不同
const trB: TranscriptResult = {
  videoId: 'v1', title: 'T', trackKind: 'auto',
  segments: [{ start: 0, duration: 2, text: 'hello' }, { start: 2, duration: 2, text: 'WORLD CHANGED' }],
};
const okProvider: LLMProvider = {
  id: 'byok', isAvailable: async () => true,
  complete: async () => JSON.stringify({ tldr: 'T', keyPoints: [], chapters: [{ ts: 0, title: 'c', summary: 's' }] }),
};

const deps = (over: any = {}) => ({
  fetchTranscript: vi.fn(async () => trA),
  getSettings: async () => ({ providerMode: 'auto' as const, endpoint: '', apiKey: '', model: '', summaryLanguage: 'zh' as const, panelDefaultOpen: false }),
  resolveProvider: async () => okProvider,
  storage: fakeStorage() as any,
  canonicalize: async (r: any) => r,
  ...over,
});

beforeEach(() => { _clearTranscriptStore(); });

describe('总结缓存内容指纹', () => {
  it('fingerprintTranscript：确定性、对内容敏感', () => {
    expect(fingerprintTranscript(trA.segments)).toBe(fingerprintTranscript(trA.segments));
    expect(fingerprintTranscript(trA.segments)).not.toBe(fingerprintTranscript(trB.segments));
  });

  it('字幕未变 → 命中缓存，不回源', async () => {
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    const r2 = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r2).toMatchObject({ ok: true, fromCache: true });
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
  });

  it('store 里字幕已换成别的内容 → 旧缓存作废、重新生成', async () => {
    const storage = fakeStorage();
    const d = deps({ storage });
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    // 模拟换源/改字幕：transcript store 里已是另一份字幕
    putTranscriptFor('youtube', { videoId: 'v1' }, trB, storage as any);
    const r2 = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect((r2 as any).fromCache).toBeUndefined();
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2);
  });

  it('旧缓存无 _th 指纹 → 仍命中（向后兼容）', async () => {
    const storage = fakeStorage();
    await storage.set({ 'sum:youtube:v1:nano:nano:zh': { tldr: 'GOOD', keyPoints: [], chapters: [], _vid: 'v1', _cachedAt: Date.now() } });
    const d = deps({ storage });
    const r = await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: true, fromCache: true });
    expect(d.fetchTranscript).not.toHaveBeenCalled();
  });
});
