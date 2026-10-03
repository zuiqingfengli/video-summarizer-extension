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
