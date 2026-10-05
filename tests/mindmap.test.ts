import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseMindmapJson, buildMindmapPrompt } from '../lib/summarize/mindmap';
import { handleMindmap, handleSummarize } from '../lib/summarize-service';
import { putTranscript, transcriptKey, _clearTranscriptStore } from '../lib/transcript-store';
import { fakeStorage } from './fakes';
import type { LLMProvider, MindmapNode, Prompt, TranscriptResult } from '../lib/types';

const tr: TranscriptResult = {
  videoId: 'v1', title: 'T', trackKind: 'auto',
  segments: [{ start: 0, duration: 2, text: 'hello world' }, { start: 65, duration: 2, text: 'second' }],
};
const mmJson = JSON.stringify({
  title: '中心主题',
  children: [{ title: '分支A', children: [{ title: '细节1' }] }, { title: '分支B' }],
});
const mmProvider = (reply: string | ((p: Prompt) => string) = mmJson, spy?: (p: Prompt) => void): LLMProvider => ({
  id: 'byok', isAvailable: async () => true,
  complete: async (p: Prompt) => { spy?.(p); return typeof reply === 'function' ? reply(p) : reply; },
});

const deps = (over: any = {}) => ({
  fetchTranscript: vi.fn(async () => tr),
  getSettings: async () => ({ providerMode: 'auto' as const, endpoint: '', apiKey: '', model: '', summaryLanguage: 'zh' as const, panelDefaultOpen: false }),
  resolveProvider: async () => mmProvider(),
  storage: fakeStorage() as any,
  canonicalize: async (r: any) => r,
  ...over,
});

beforeEach(() => _clearTranscriptStore());

const countNodes = (n: MindmapNode): number => 1 + (n.children ?? []).reduce((a, c) => a + countNodes(c), 0);
const maxDepth = (n: MindmapNode): number => 1 + Math.max(0, ...(n.children ?? []).map(maxDepth));

describe('parseMindmapJson', () => {
  it('parses nested mindmap json', () => {
    const m = parseMindmapJson(mmJson);
    expect(m.title).toBe('中心主题');
    expect(m.children![0].children![0].title).toBe('细节1');
  });
  it('strips markdown fences and tolerates prose around json', () => {
    expect(parseMindmapJson('```json\n' + mmJson + '\n```').children).toHaveLength(2);
    expect(parseMindmapJson('前面废话 {"title":"x"} 后面废话').title).toBe('x');
  });
  it('throws on non-object top level', () => {
    expect(() => parseMindmapJson('null')).toThrow();
    expect(() => parseMindmapJson('[{"title":"a"}]')).toThrow();
    expect(() => parseMindmapJson('"text"')).toThrow();
    expect(() => parseMindmapJson('42')).toThrow();
    expect(() => parseMindmapJson('not json')).toThrow();
  });
  it('truncates beyond depth 3', () => {
    const deep = JSON.stringify({
      title: 'r',
      children: [{ title: 'a', children: [{ title: 'b', children: [{ title: 'c', children: [{ title: 'd' }] }] }] }],
    });
    const m = parseMindmapJson(deep);
    expect(maxDepth(m)).toBe(3);
    expect(m.children![0].children![0].title).toBe('b');
    expect(m.children![0].children![0].children).toBeUndefined();
  });
  it('truncates beyond 30 nodes', () => {
    const wide = JSON.stringify({
      title: 'r',
      children: Array.from({ length: 40 }, (_, i) => ({ title: `n${i}` })),
    });
    const m = parseMindmapJson(wide);
    expect(countNodes(m)).toBe(30);
    expect(m.children).toHaveLength(29);
    expect(m.children![28].title).toBe('n28');
  });
  it('drops non-object children and coerces title to string', () => {
    const m = parseMindmapJson('{"title":"r","children":[null,"x",42,{"title":"ok"},{"children":[{"title":"noTitleParent"}]}]}');
    expect(m.children).toHaveLength(2);
    expect(m.children![0].title).toBe('ok');
    expect(m.children![1].title).toBe(''); // 缺 title 的节点保留（tolerant），由上层 empty 检查兜底
    const t = parseMindmapJson('{"title":42}');
    expect(t.title).toBe('42');
  });
  it('ignores children that are not arrays', () => {
    const m = parseMindmapJson('{"title":"r","children":"oops"}');
    expect(m.children).toBeUndefined();
  });
});

describe('buildMindmapPrompt', () => {
  it('embeds transcript and schema constraints', () => {
    const p = buildMindmapPrompt('CTX', 'zh');
    expect(p.user).toContain('CTX');
    expect(p.system).toContain('30');
    const en = buildMindmapPrompt('CTX', 'en');
    expect(en.system).toContain('mind map');
  });
});

describe('handleMindmap', () => {
  it('returns mindmap on happy path; transcript in prompt', async () => {
    let seen: Prompt | undefined;
    const d = deps({ resolveProvider: async () => mmProvider(mmJson, p => { seen = p; }) });
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: true, mindmap: { title: '中心主题' } });
    if (r.ok) expect(countNodes(r.mindmap)).toBe(4); // 根 + 2 分支 + 1 细节
    expect(seen?.user).toContain('[0:00] hello world');
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
  });
  it('does not fetch when transcript store hits', async () => {
    putTranscript(transcriptKey('youtube', 'v1'), tr);
    const d = deps();
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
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
    const d2 = deps({ fetchTranscript: d.fetchTranscript });
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d2);
    expect(r.ok).toBe(true);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1); // store 命中，未再回源
  });
  it('caches result; second call skips provider entirely', async () => {
    const calls: Prompt[] = [];
    const d = deps({ resolveProvider: async () => mmProvider(mmJson, p => calls.push(p)) });
    await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    const r2 = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r2).toMatchObject({ ok: true, fromCache: true });
    expect(calls).toHaveLength(1);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
  });
  it('does not collide with summary cache', async () => {
    const sumProvider: LLMProvider = {
      id: 'byok', isAvailable: async () => true,
      complete: async () => JSON.stringify({ tldr: 'T', keyPoints: [], chapters: [{ ts: 0, title: 'c', summary: 's' }] }),
    };
    const mmCalls: Prompt[] = [];
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, { ...d, resolveProvider: async () => sumProvider });
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, { ...d, resolveProvider: async () => mmProvider(mmJson, p => mmCalls.push(p)) });
    expect(r.ok).toBe(true);
    expect(mmCalls).toHaveLength(1); // 总结缓存命中不等于导图缓存命中
  });
  it('ASR 部分转写产的导图不缓存——重试拿全量', async () => {
    const calls: Prompt[] = [];
    const partial: TranscriptResult = { ...tr, partial: true, coverageSec: 120 };
    const d = deps({
      fetchTranscript: vi.fn(async () => partial),
      resolveProvider: async () => mmProvider(mmJson, p => calls.push(p)),
    });
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r.ok).toBe(true);
    const r2 = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r2.ok).toBe(true);
    expect((r2 as any).fromCache).toBeUndefined(); // 未命中缓存
    expect(calls).toHaveLength(2); // 每次都重新调 LLM
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1); // transcript store 仍复用
  });

  it('repairs once on parse failure then succeeds', async () => {
    const prompts: Prompt[] = [];
    let n = 0;
    const p: LLMProvider = {
      id: 'byok', isAvailable: async () => true,
      complete: async (pr: Prompt) => { prompts.push(pr); return n++ === 0 ? 'totally broken' : mmJson; },
    };
    const d = deps({ resolveProvider: async () => p });
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: true, mindmap: { title: '中心主题' } });
    expect(prompts).toHaveLength(2);
    expect(prompts[1].system).toContain('修复');
    expect(prompts[1].user).toBe('totally broken');
  });
  it('returns LLM_FAILED when both attempts fail to parse', async () => {
    const calls: Prompt[] = [];
    const d = deps({ resolveProvider: async () => mmProvider('garbage', p => calls.push(p)) });
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: false, code: 'LLM_FAILED', message: '思维导图生成失败' });
    expect(calls).toHaveLength(2);
    // 失败结果不缓存：重试应再次调用 provider
    const r2 = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r2.ok).toBe(false);
    expect(calls.length).toBeGreaterThan(2);
  });
  it('returns LLM_FAILED for semantically empty json ({})', async () => {
    const d = deps({ resolveProvider: async () => mmProvider('{}') });
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: false, code: 'LLM_FAILED' });
  });
  it('returns NO_CAPTIONS for empty transcript', async () => {
    const empty: TranscriptResult = { videoId: 'v1', title: 'T', trackKind: 'auto', segments: [] };
    const d = deps({ fetchTranscript: async () => empty });
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r).toMatchObject({ ok: false, code: 'NO_CAPTIONS' });
  });
  it('truncates context beyond 50K chars', async () => {
    const big: TranscriptResult = {
      videoId: 'v1', title: 'T', trackKind: 'auto',
      segments: [{ start: 0, duration: 10, text: 'x'.repeat(60_000) }],
    };
    let seen: Prompt | undefined;
    const d = deps({ fetchTranscript: async () => big, resolveProvider: async () => mmProvider(mmJson, p => { seen = p; }) });
    const r = await handleMindmap({ source: 'youtube', videoId: 'v1' }, d);
    expect(r.ok).toBe(true);
    expect(seen?.user).toContain('已截断');
    expect(seen!.user.length).toBeLessThan(60_000);
  });
});
