import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleAsk } from '../lib/summarize-service';
import { _clearTranscriptStore } from '../lib/transcript-store';
import { fakeStorage } from './fakes';
import type { LLMProvider, Prompt, Settings, TranscriptResult } from '../lib/types';

const baseSettings = (over: Partial<Settings> = {}): Settings => ({
  providerMode: 'auto', endpoint: '', apiKey: '', model: '', summaryLanguage: 'zh',
  panelDefaultOpen: false, autoSummarize: false, customPrompt: '',
  asrEnabled: false, asrEndpoint: '', asrApiKey: '', asrModel: '',
  embedEnabled: true, embedEndpoint: 'https://api.siliconflow.cn/v1', embedApiKey: '', embedModel: 'BAAI/bge-m3',
  ...over,
});

const qaProvider = (answer = 'ans', spy?: (p: Prompt) => void): LLMProvider => ({
  id: 'byok', isAvailable: async () => true,
  complete: async (p: Prompt) => { spy?.(p); return answer; },
});

beforeEach(() => _clearTranscriptStore());

describe('handleAsk + embedding 检索', () => {
  it('向量检索把预算留给语义最相关的后段，而非文件开头', async () => {
    const big: TranscriptResult = {
      videoId: 'v1', title: 'T', trackKind: 'auto',
      segments: [
        { start: 0, duration: 2, text: 'cook '.repeat(15000) },        // 首块：无关、约 75k 字符
        { start: 600, duration: 2, text: '量子纠缠 '.repeat(50) },      // 后块：相关、约 250 字符
      ],
    };
    const embed = vi.fn(async (texts: string[]) =>
      texts.map(t => (t.includes('量子') ? [1, 0] : [0, 1])));
    let seen: Prompt | undefined;
    const d: any = {
      fetchTranscript: async () => big,
      getSettings: async () => baseSettings(),
      resolveProvider: async () => qaProvider('ans', p => { seen = p; }),
      storage: fakeStorage(),
      canonicalize: async (r: any) => r,
      embed,
    };
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: '量子纠缠是什么？' }, d);
    expect(r.ok).toBe(true);
    expect(seen!.user).toContain('量子纠缠');
    expect(seen!.user).not.toContain('cook');
    expect(seen!.user).toContain('截断');
  });

  it('分块向量命中缓存，第二次提问只向量化问题', async () => {
    const tr: TranscriptResult = {
      videoId: 'v1', title: 'T', trackKind: 'auto',
      segments: [
        { start: 0, duration: 2, text: 'cook '.repeat(300) },
        { start: 100, duration: 2, text: '量子纠缠 '.repeat(20) },
      ],
    };
    const calls: number[] = [];
    const embed = vi.fn(async (texts: string[]) => {
      calls.push(texts.length);
      return texts.map(t => (t.includes('量子') ? [1, 0] : [0, 1]));
    });
    const d: any = {
      fetchTranscript: async () => tr,
      getSettings: async () => baseSettings(),
      resolveProvider: async () => qaProvider(),
      storage: fakeStorage(),
      canonicalize: async (r: any) => r,
      embed,
    };
    await handleAsk({ source: 'youtube', videoId: 'v1', question: '量子纠缠' }, d); // [问题 + 2 块] 批量一次
    const firstCount = calls.length;
    expect(firstCount).toBe(1); // 问题+两块一次批量请求
    calls.length = 0;
    await handleAsk({ source: 'youtube', videoId: 'v1', question: '量子纠缠' }, d); // 全命中缓存，仅问题
    expect(calls).toEqual([1]);
  });

  it('embedding 失败自动退回 BM25，问答仍成功', async () => {
    const tr: TranscriptResult = {
      videoId: 'v1', title: 'T', trackKind: 'auto',
      segments: [{ start: 0, duration: 2, text: '这里讲量子纠缠的基本原理' }],
    };
    let seen: Prompt | undefined;
    const d: any = {
      fetchTranscript: async () => tr,
      getSettings: async () => baseSettings(),
      resolveProvider: async () => qaProvider('ans', p => { seen = p; }),
      storage: fakeStorage(),
      canonicalize: async (r: any) => r,
      embed: vi.fn(async () => { throw new Error('网络不通'); }),
    };
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: '量子纠缠' }, d);
    expect(r.ok).toBe(true);
    expect(seen!.user).toContain('量子纠缠');
  });

  it('两阶段：长视频只向量化 BM25 命中的候选块，而非全部', async () => {
    const segs = Array.from({ length: 60 }, (_, i) => ({
      start: i * 60, duration: 60,
      text: i === 37 ? '这里讨论量子纠缠的基本原理' : '无关内容'.repeat(300),
    }));
    const tr: TranscriptResult = { videoId: 'v1', title: 'T', trackKind: 'auto', segments: segs };
    const calls: number[] = [];
    const embed = vi.fn(async (texts: string[]) => {
      calls.push(texts.length);
      return texts.map(t => (t.includes('量子') ? [1, 0] : [0, 1]));
    });
    const d: any = {
      fetchTranscript: async () => tr,
      getSettings: async () => baseSettings(),
      resolveProvider: async () => qaProvider(),
      storage: fakeStorage(),
      canonicalize: async (r: any) => r,
      embed,
    };
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: '量子纠缠是什么？' }, d);
    expect(r.ok).toBe(true);
    expect(calls).toEqual([2]); // 问题 + 唯一命中块；60 块未全量向量化
  });

  it('embed 关闭时不调用向量化（走 BM25）', async () => {
    const tr: TranscriptResult = {
      videoId: 'v1', title: 'T', trackKind: 'auto',
      segments: [{ start: 0, duration: 2, text: '量子纠缠' }],
    };
    const embed = vi.fn(async () => [[1, 0]]);
    const d: any = {
      fetchTranscript: async () => tr,
      getSettings: async () => baseSettings({ embedEnabled: false }),
      resolveProvider: async () => qaProvider(),
      storage: fakeStorage(),
      canonicalize: async (r: any) => r,
      embed,
    };
    const r = await handleAsk({ source: 'youtube', videoId: 'v1', question: '量子纠缠' }, d);
    expect(r.ok).toBe(true);
    expect(embed).not.toHaveBeenCalled();
  });
});
