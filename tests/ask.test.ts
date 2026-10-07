import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleAsk, handleSummarize } from '../lib/summarize-service';
import { putTranscript, transcriptKey, _clearTranscriptStore } from '../lib/transcript-store';
import { fakeStorage } from './fakes';
import type { LLMProvider, Prompt, TranscriptResult } from '../lib/types';

const tr: TranscriptResult = {
  videoId: 'v1', title: 'T', trackKind: 'auto',
  segments: [{ start: 0, duration: 2, text: 'hello world' }, { start: 65, duration: 2, text: 'second' }],
};
const qaProvider = (answer = 'the answer', spy?: (p: Prompt) => void): LLMProvider => ({
  id: 'byok', isAvailable: async () => true,
  complete: async (p: Prompt) => { spy?.(p); return answer; },
});

const deps = (over: any = {}) => ({
  fetchTranscript: vi.fn(async () => tr),
  getSettings: async () => ({ providerMode: 'auto' as const, endpoint: '', apiKey: '', model: '', summaryLanguage: 'zh' as const, panelDefaultOpen: false }),
  resolveProvider: async () => qaProvider(),
  storage: fakeStorage() as any,
  canonicalize: async (r: any) => r,
  ...over,
});

beforeEach(() => _clearTranscriptStore());

describe('handleAsk', () => {
  it('answers on happy path; store miss falls back to fetchTranscript', async () => {
    const d = deps();
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: '讲了什么？' }, d);
    expect(r).toMatchObject({ ok: true, answer: 'the answer' });
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
  });
  it('does not fetch when transcript store hits', async () => {
    putTranscript(transcriptKey('youtube', 'v1'), tr);
    const d = deps();
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q' }, d);
    expect(r.ok).toBe(true);
    expect(d.fetchTranscript).not.toHaveBeenCalled();
  });
  it('reuses transcript written by handleSummarize', async () => {
    const sumProvider: LLMProvider = {
      id: 'byok', isAvailable: async () => true,
      complete: async () => JSON.stringify({ tldr: 'T', keyPoints: [], chapters: [{ ts: 0, title: 'c', summary: 's' }] }),
    };
    const d = deps({ resolveProvider: async () => sumProvider });
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q' }, d);
    expect(r.ok).toBe(true);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1); // 命中 summarize 写入的 store
  });
  it('rejects empty / non-string questions', async () => {
    const d = deps();
    expect(await handleAsk({ source: 'youtube', videoId: 'v1', question: '' }, d))
      .toMatchObject({ ok: false, code: 'FETCH_FAILED', message: '问题为空' });
    expect(await handleAsk({ source: 'youtube', videoId: 'v1', question: '   ' }, d))
      .toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(await handleAsk({ source: 'youtube', videoId: 'v1' } as any, d))
      .toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(d.fetchTranscript).not.toHaveBeenCalled();
  });
  it('maps fetch errors to error codes', async () => {
    const d = deps({ fetchTranscript: async () => { const e = new Error('x'); (e as any).code = 'NO_CAPTIONS'; throw e; } });
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q' }, d);
    expect(r).toMatchObject({ ok: false, code: 'NO_CAPTIONS' });
  });
  it('maps provider errors (LLM_FAILED) and unknown codes', async () => {
    const bad: LLMProvider = { id: 'byok', isAvailable: async () => true, complete: async () => { const e = new Error('llm'); (e as any).code = 'LLM_FAILED'; throw e; } };
    const d = deps({ resolveProvider: async () => bad });
    expect(await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q' }, d))
      .toMatchObject({ ok: false, code: 'LLM_FAILED' });
    const weird = deps({ resolveProvider: async () => { throw new Error('provider dead'); } });
    expect(await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q' }, weird))
      .toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });
  it('uses different store keys for different bilibili cids', async () => {
    // 回显请求的 videoId——与生产 fetchTranscript 一致（溯源校验要求内容归属匹配）
    const d = deps({ fetchTranscript: vi.fn(async (req: any) => ({ ...tr, videoId: req.videoId })) });
    await handleAsk({ source: 'bilibili', videoId: 'BV1', cid: 100, question: 'q' }, d);
    await handleAsk({ source: 'bilibili', videoId: 'BV1', cid: 200, question: 'q' }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2); // 分 P 不串 transcript
    await handleAsk({ source: 'bilibili', videoId: 'BV1', cid: 100, question: 'q2' }, d);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(2); // 第二遍命中
  });
  it('sends formatted transcript + question in prompt', async () => {
    let seen: Prompt | undefined;
    const d = deps({ resolveProvider: async () => qaProvider('a', p => { seen = p; }) });
    await handleAsk({ source: 'youtube', videoId: 'v1', question: '讲了什么？' }, d);
    expect(seen?.user).toContain('[0:00] hello world');
    expect(seen?.user).toContain('[1:05] second');
    expect(seen?.user).toContain('讲了什么？');
    expect(seen?.system).toContain('问答');
  });
  it('truncates context beyond 50K chars', async () => {
    const big: TranscriptResult = {
      videoId: 'v1', title: 'T', trackKind: 'auto',
      segments: [{ start: 0, duration: 10, text: 'x'.repeat(60_000) }],
    };
    let seen: Prompt | undefined;
    const d = deps({ fetchTranscript: async () => big, resolveProvider: async () => qaProvider('a', p => { seen = p; }) });
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q' }, d);
    expect(r.ok).toBe(true);
    expect(seen?.user).toContain('已截断');
    expect(seen!.user.length).toBeLessThan(60_000);
  });
  it('returns NO_CAPTIONS for empty transcript', async () => {
    const empty: TranscriptResult = { videoId: 'v1', title: 'T', trackKind: 'auto', segments: [] };
    const d = deps({ fetchTranscript: async () => empty });
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: 'q' }, d);
    expect(r).toMatchObject({ ok: false, code: 'NO_CAPTIONS' });
  });
  it('历史问答注入 prompt——多轮追问有上下文', async () => {
    const storage = fakeStorage();
    await storage.set({
      'qa:youtube:v1': { entries: [
        { q: 'UP主去哪了', a: '肯尼亚', t: 1 },
        { q: '去干嘛', a: '看二手市场', t: 2 },
      ], _cachedAt: Date.now() },
    });
    let seen: Prompt | undefined;
    const d = deps({ storage, resolveProvider: async () => qaProvider('a', p => { seen = p; }) });
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: '那边生意好做吗' }, d);
    expect(r.ok).toBe(true);
    expect(seen?.user).toContain('此前的问答记录');
    expect(seen?.user).toContain('UP主去哪了');
    expect(seen?.user).toContain('肯尼亚');
    // 当前问题仍是最后一条、且不与历史重复
    expect(seen?.user).toContain('那边生意好做吗');
  });
  it('历史轮数超上限只取最近几轮，且本轮不进历史 prompt', async () => {
    const storage = fakeStorage();
    const entries = Array.from({ length: 8 }, (_, i) => ({ q: `旧问${i}`, a: `旧答${i}`, t: i }));
    await storage.set({ 'qa:youtube:v1': { entries, _cachedAt: Date.now() } });
    let seen: Prompt | undefined;
    const d = deps({ storage, resolveProvider: async () => qaProvider('a', p => { seen = p; }) });
    await handleAsk({ source: 'youtube', videoId: 'v1', question: '本轮问题' }, d);
    expect(seen?.user).not.toContain('旧问0'); // 超过 4 轮上限——最早的被丢弃
    expect(seen?.user).toContain('旧问7');
    // 本轮问题只出现在"用户问题"位，不应在历史块里复写一遍
    const histPart = seen!.user.split('用户问题')[0];
    expect(histPart).not.toContain('本轮问题');
  });
  it('qa: 跨视频治理——历史超 80 个视频时淘汰最旧（qa: 已非缓存清理范围）', async () => {
    const storage = fakeStorage();
    const seeds: Record<string, any> = {};
    for (let i = 0; i < 85; i++) {
      seeds[`qa:youtube:v${String(i).padStart(3, '0')}`] = { entries: [{ q: 'q', a: 'a', t: i }], _cachedAt: 1000 + i };
    }
    await storage.set(seeds);
    const d = deps({ storage });
    const r = await handleAsk({ source: 'youtube', videoId: 'vNew', question: 'q' }, d);
    expect(r.ok).toBe(true);
    const qaKeys = Object.keys(await storage.get(null)).filter(k => k.startsWith('qa:'));
    expect(qaKeys.length).toBeLessThanOrEqual(80);
    expect(qaKeys).toContain('qa:youtube:vNew'); // 刚问的最新的保留
  });
});
