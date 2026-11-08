import { describe, it, expect, vi } from 'vitest';
import { summarizeTranscript } from '../lib/summarize';
import { chunkSegments } from '../lib/summarize/transcript';
import { VideoSummaryError } from '../lib/types';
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

const callUsers = (p: LLMProvider) => (p.complete as any).mock.calls.map((c: any[]) => c[0].user as string);

describe('summarizeTranscript', () => {
  it('single call for short transcript', async () => {
    const p = provider(() => okJson);
    const s = await summarizeTranscript(p, t(5), 'zh');
    expect(s.tldr).toBe('T');
    expect(p.complete).toHaveBeenCalledTimes(1);
  });

  it('map-reduce for long transcript', async () => {
    const tr = t(50);
    const chunks = chunkSegments(tr.segments, 500);
    expect(chunks.length).toBe(13); // 固定数据：每块约 4 段 → 50 段切 13 块
    // notes 调用返回带序号标记的笔记，reduce 调用返回最终 JSON
    const p = provider(u => {
      const m = u.match(/第 (\d+)\/\d+ 段字幕/);
      return m ? `NOTE(${m[1]})` : okJson;
    });
    const s = await summarizeTranscript(p, tr, 'zh', { singleCallMax: 100, chunkMax: 500 });
    expect(s.tldr).toBe('T');
    const users = callUsers(p);
    // 总调用次数 = chunks 次 notes + 1 次 reduce
    expect(users).toHaveLength(chunks.length + 1);
    // notes 调用按 第1/N段 … 第N/N段 顺序传递
    for (let i = 0; i < chunks.length; i++) {
      expect(users[i]).toContain(`第 ${i + 1}/${chunks.length} 段字幕`);
    }
    // 最后一次 reduce 调用的 user 包含全部 notes 内容
    const reduceUser = users[users.length - 1];
    expect(reduceUser).toContain('分段笔记');
    for (let i = 1; i <= chunks.length; i++) {
      expect(reduceUser).toContain(`NOTE(${i})`);
    }
  });

  it('map-reduce notes 并发执行（限流 3）', async () => {
    const tr = t(50);
    const _chunks = chunkSegments(tr.segments, 500);
    let inFlight = 0, maxInFlight = 0;
    const p: LLMProvider = {
      id: 'fake', isAvailable: async () => true,
      complete: vi.fn(async ({ user }: any) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(r => setTimeout(r, 5)); // 模拟网络延迟，让并发窗口可见
        inFlight--;
        const m = String(user).match(/第 (\d+)\/\d+ 段字幕/);
        return m ? `NOTE(${m[1]})` : okJson;
      }),
    };
    const s = await summarizeTranscript(p, tr, 'zh', { singleCallMax: 100, chunkMax: 500 });
    expect(s.tldr).toBe('T');
    expect(maxInFlight).toBe(3); // 13 块按 3 并发跑 → 峰值在飞 3
  });

  it('notes 并发数可按 provider 自适应（传 5 时峰值在飞 5）', async () => {
    const tr = t(50);
    let inFlight = 0, maxInFlight = 0;
    const p: LLMProvider = {
      id: 'fake', isAvailable: async () => true,
      complete: vi.fn(async ({ user }: any) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(r => setTimeout(r, 5));
        inFlight--;
        const m = String(user).match(/第 (\d+)\/\d+ 段字幕/);
        return m ? `NOTE(${m[1]})` : okJson;
      }),
    };
    const s = await summarizeTranscript(p, tr, 'zh', { singleCallMax: 100, chunkMax: 500, notesConcurrency: 5 });
    expect(s.tldr).toBe('T');
    expect(maxInFlight).toBe(5); // 13 块按 5 并发 → 峰值 5
  });

  it('single-chunk map-reduce shortcut uses one call', async () => {
    const p = provider(() => okJson);
    // full 超过 singleCallMax 走切块，但 chunkMax 足够大只切出 1 块 → 短路为单次调用
    const s = await summarizeTranscript(p, t(5), 'zh', { singleCallMax: 10, chunkMax: 1_000_000 });
    expect(s.tldr).toBe('T');
    expect(p.complete).toHaveBeenCalledTimes(1);
    const user = callUsers(p)[0];
    expect(user).toContain('完整字幕');
    expect(user).not.toContain('分段笔记');
    expect(user).not.toContain('段字幕');
  });

  it('propagates provider network errors', async () => {
    const p = provider(() => { throw new Error('network down'); });
    // 网络异常不吞掉、不产生降级 Summary，直接 reject
    await expect(summarizeTranscript(p, t(5), 'zh')).rejects.toThrow('network down');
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

  it('degrades to rawText when repair call rejects', async () => {
    let n = 0;
    const p = provider(() => {
      n++;
      if (n === 2) throw new Error('repair request failed');
      return 'bad json';
    });
    const s = await summarizeTranscript(p, t(5), 'zh');
    expect(s.rawText).toBe('bad json');
    expect(p.complete).toHaveBeenCalledTimes(2);
  });

  it('treats empty-json {} as parse failure and retries', async () => {
    let n = 0;
    const p = provider(() => { n++; return n === 1 ? '{}' : okJson; });
    const s = await summarizeTranscript(p, t(5), 'zh');
    expect(s.tldr).toBe('T');
    expect(p.complete).toHaveBeenCalledTimes(2); // 空 JSON 触发了 repair
  });

  it('degrades to rawText when both responses are empty-json', async () => {
    const p = provider(() => '{}');
    const s = await summarizeTranscript(p, t(5), 'zh');
    expect(s.rawText).toBe('{}');
  });

  it('token 预算不足时即使字符数未超也直接分段（不发注定溢出的全量请求）', async () => {
    const tr: TranscriptResult = {
      videoId: 'v', title: 't', trackKind: 'auto',
      segments: Array.from({ length: 3000 }, (_, i) => ({ start: i, duration: 1, text: '中文内容测试字幕' })),
    };
    const p = provider((u: string) => {
      const m = u.match(/第 (\d+)\/(\d+) 段字幕/);
      return m ? `NOTE(${m[1]})` : okJson;
    });
    const s = await summarizeTranscript(p, tr, 'zh', { singleCallMax: 80_000, chunkMax: 24_000, singleCallMaxTokens: 1_000 });
    expect(s.tldr).toBe('T');
    const users = callUsers(p);
    expect(users.some((u: string) => u.includes('完整字幕'))).toBe(false); // 未走全量单调用
    expect((p.complete as any).mock.calls.length).toBeGreaterThan(1);
  });

  it('token 预算充足时短字幕仍单次调用', async () => {
    const p = provider(() => okJson);
    const s = await summarizeTranscript(p, t(5), 'zh', { singleCallMaxTokens: 100_000 });
    expect(s.tldr).toBe('T');
    expect(p.complete).toHaveBeenCalledTimes(1);
  });

  it('throws NO_CAPTIONS on empty segments', async () => {
    const p = provider(() => okJson);
    const empty: TranscriptResult = { videoId: 'v', title: 't', trackKind: 'auto', segments: [] };
    await expect(summarizeTranscript(p, empty, 'zh')).rejects.toThrow(VideoSummaryError);
    await expect(summarizeTranscript(p, empty, 'zh')).rejects.toMatchObject({ code: 'NO_CAPTIONS' });
    expect(p.complete).not.toHaveBeenCalled();
  });
});

describe('进度 / 自定义提示词 / 流式', () => {
  it('单调用路径上报 reduce 阶段', async () => {
    const onProgress = vi.fn();
    await summarizeTranscript(provider(() => okJson), t(5), 'zh', {}, { onProgress });
    expect(onProgress).toHaveBeenCalledWith({ stage: 'reduce' });
  });

  it('map-reduce 路径按批次上报 notes i/n 与最终 reduce', async () => {
    const tr = t(50);
    const chunks = chunkSegments(tr.segments, 500);
    const onProgress = vi.fn();
    await summarizeTranscript(provider(() => okJson), tr, 'zh',
      { singleCallMax: 100, chunkMax: 500 }, { onProgress });
    const notesCalls = onProgress.mock.calls.map(c => c[0]).filter(i => i.stage === 'notes');
    expect(notesCalls.at(-1)).toEqual({ stage: 'notes', i: chunks.length, n: chunks.length });
    expect(onProgress).toHaveBeenCalledWith({ stage: 'reduce' });
  });

  it('customPrompt 追加到最终 prompt 的 system', async () => {
    const p = provider(() => okJson);
    await summarizeTranscript(p, t(5), 'zh', {}, { customPrompt: '侧重技术细节' });
    const sys = (p.complete as any).mock.calls[0][0].system as string;
    expect(sys).toContain('侧重技术细节');
  });

  it('provider.stream 存在且 onDelta 给出时走流式，delta 逐帧回调', async () => {
    const deltas: string[] = [];
    const stream = vi.fn(async (_p: any, onDelta: (d: string) => void) => {
      for (const part of ['{"tldr":"T"', ',"keyPoints":[],"chapters":[]}']) onDelta(part);
      return '{"tldr":"T","keyPoints":[],"chapters":[]}';
    });
    const p: LLMProvider = { id: 'fake', isAvailable: async () => true, complete: vi.fn(async () => okJson), stream };
    const s = await summarizeTranscript(p, t(5), 'zh', {}, { onDelta: d => deltas.push(d) });
    expect(s.tldr).toBe('T');
    expect(stream).toHaveBeenCalledTimes(1);
    expect(deltas.join('')).toBe('{"tldr":"T","keyPoints":[],"chapters":[]}');
  });

  it('provider 无 stream 时退化 complete（delta 空跑不报错）', async () => {
    const p = provider(() => okJson);
    const deltas: string[] = [];
    const s = await summarizeTranscript(p, t(5), 'zh', {}, { onDelta: d => deltas.push(d) });
    expect(s.tldr).toBe('T');
    expect(p.complete).toHaveBeenCalledTimes(1);
    expect(deltas).toHaveLength(0);
  });

  it('stream 中途失败 → 回退 complete 保住结果', async () => {
    const stream = vi.fn(async (_p: any, onDelta: (d: string) => void) => {
      onDelta('{"tldr":"部分'); // 已推了点增量再断
      throw new Error('stream broken');
    });
    const p: LLMProvider = { id: 'fake', isAvailable: async () => true, complete: vi.fn(async () => okJson), stream };
    const s = await summarizeTranscript(p, t(5), 'zh', {}, { onDelta: () => {} });
    expect(s.tldr).toBe('T');
    expect(stream).toHaveBeenCalledTimes(1);
    expect(p.complete).toHaveBeenCalledTimes(1); // 回退了一次
  });

  it('单调用超模型上下文 → 降级分段 map-reduce 出结果', async () => {
    let n = 0;
    const p = provider(u => {
      n++;
      // 第一次（单调用全量）报上下文超限，之后 notes/reduce 正常
      if (n === 1) throw new Error("This model's maximum context length is 65536 tokens. However, your request has 90000 tokens");
      const m = u.match(/第 (\d+)\/\d+ 段字幕/);
      return m ? `NOTE(${m[1]})` : okJson;
    });
    const s = await summarizeTranscript(p, t(50), 'zh', { singleCallMax: 100_000, chunkMax: 500 });
    expect(s.tldr).toBe('T');
    expect(n).toBeGreaterThan(2); // 失败后走了 notes+reduce 分段路径
  });

  it('非上下文类错误（网络断等）不误判，直接抛', async () => {
    const p = provider(() => { throw new Error('socket hangup'); });
    await expect(summarizeTranscript(p, t(5), 'zh', { singleCallMax: 100_000, chunkMax: 500 }))
      .rejects.toThrow('socket hangup');
  });

  // 旧版 isContextOverflow 用裸词根 tokens?——"invalid token"/"token expired"
  // 这类鉴权错会被误判为溢出：长字幕走分段路径后 N 个 notes 请求各自再烧
  // 一次付费调用（allSettled 吞成原文降级），最后 reduce 才又撞上同一个错。
  // 断言 complete 只调 1 次 = 没有白烧分块请求
  it.each([
    'LLM 请求失败 401: invalid token',
    'LLM 请求失败 401: token expired',
    'LLM 请求失败 402: Insufficient Balance',
    'LLM 请求失败 403: permission denied',
    'LLM 请求失败 429: Rate limit reached for tokens per minute',
    'Incorrect API key provided',
  ])('鉴权/配额/限流错误不触发分段降级：%s', async (msg) => {
    const p = provider(() => { throw new Error(msg); });
    await expect(summarizeTranscript(p, t(50), 'zh', { singleCallMax: 100_000, chunkMax: 500 }))
      .rejects.toThrow(msg);
    expect(p.complete).toHaveBeenCalledTimes(1);
  });

  // 真·上下文溢出的各家文案变体，仍要命中分段降级路径
  const overflowOnFinal = (msg: string) => provider(u => {
    if (u.includes('完整字幕')) throw new Error(msg);
    const m = u.match(/第 (\d+)\/\d+ 段字幕/);
    return m ? `NOTE(${m[1]})` : okJson;
  });

  it.each([
    'LLM 请求失败 400: This model\'s maximum context length is 65536 tokens. However, your request has 90000 tokens',
    'LLM 请求失败 400: context_length_exceeded: the token count exceeds the model\'s context length',
    'LLM 请求失败 400: prompt is too long',
    'LLM 请求失败 413: request entity too large',
  ])('上下文溢出各文案仍触发降级：%s', async (msg) => {
    const p = overflowOnFinal(msg);
    const s = await summarizeTranscript(p, t(50), 'zh', { singleCallMax: 100_000, chunkMax: 500 });
    expect(s.tldr).toBe('T');
    expect(p.complete).toHaveBeenCalledTimes(15); // 1 次全量溢出 + 13 notes + 1 reduce（reduce 不含"完整字幕"）
  });

  it('map-reduce 单块 notes 失败 → 降级原文进 reduce 不整盘崩', async () => {
    const tr = t(50);
    const chunks = chunkSegments(tr.segments, 500);
    const p = provider(u => {
      const m = u.match(/第 (\d+)\/\d+ 段字幕/);
      if (m && Number(m[1]) === 2) throw new Error('rate limited'); // 第 2 块失败
      if (m) return `NOTE(${m[1]})`;
      return okJson;
    });
    const s = await summarizeTranscript(p, tr, 'zh', { singleCallMax: 100, chunkMax: 500 });
    expect(s.tldr).toBe('T');
    const users = callUsers(p);
    const reduceUser = users[users.length - 1];
    expect(reduceUser).toContain(`NOTE(1)`);
    expect(reduceUser).toContain(`NOTE(${chunks.length})`);
    // 失败块降级为原文截断——reduce 输入里带原始字幕行标记
    expect(reduceUser).toContain('[0:');
  });
});
