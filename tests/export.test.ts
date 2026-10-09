import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fmtSrtTs, buildSrt, buildMarkdown, exportFilename } from '../lib/export';
import { handleExport, handleSummarize } from '../lib/summarize-service';
import { putTranscript, transcriptKey, _clearTranscriptStore } from '../lib/transcript-store';
import { fakeStorage } from './fakes';
import type { LLMProvider, Summary, TranscriptResult } from '../lib/types';

const tr: TranscriptResult = {
  videoId: 'v1', title: 'Test Video', trackKind: 'auto',
  segments: [
    { start: 0, duration: 2, text: 'hello world' },
    { start: 65.5, duration: 3, text: 'second line' },
  ],
};
const sumJson = JSON.stringify({
  tldr: 'TLDR', keyPoints: ['要点甲', '要点乙'],
  chapters: [{ ts: 0, title: '开场', summary: '介绍' }, { ts: 65, title: '正题', summary: '内容' }],
});
const okProvider: LLMProvider = {
  id: 'byok', isAvailable: async () => true, complete: async () => sumJson,
};

const deps = (over: any = {}) => ({
  fetchTranscript: vi.fn(async () => tr),
  getSettings: async () => ({ providerMode: 'auto' as const, endpoint: '', apiKey: '', model: '', summaryLanguage: 'zh' as const, panelDefaultOpen: false }),
  resolveProvider: async () => okProvider,
  storage: fakeStorage() as any,
  canonicalize: async (r: any) => r,
  ...over,
});

beforeEach(() => _clearTranscriptStore());

describe('fmtSrtTs', () => {
  it('formats zero and fractional seconds', () => {
    expect(fmtSrtTs(0)).toBe('00:00:00,000');
    expect(fmtSrtTs(1.5)).toBe('00:00:01,500');
  });
  it('formats hours', () => {
    expect(fmtSrtTs(3661.25)).toBe('01:01:01,250');
  });
  it('clamps negative and non-finite to zero', () => {
    expect(fmtSrtTs(-5)).toBe('00:00:00,000');
    expect(fmtSrtTs(NaN)).toBe('00:00:00,000');
    expect(fmtSrtTs(Infinity)).toBe('00:00:00,000');
  });
});

describe('buildSrt', () => {
  it('numbers cues from 1 with start --> end', () => {
    const srt = buildSrt([{ start: 0, duration: 2, text: 'hi' }]);
    expect(srt).toBe('1\n00:00:00,000 --> 00:00:02,000\nhi\n');
  });
  it('falls back to 1s duration when duration <= 0', () => {
    const srt = buildSrt([{ start: 10, duration: 0, text: 'x' }]);
    expect(srt).toContain('00:00:10,000 --> 00:00:11,000');
  });
  it('separates cues with blank line, preserves multiline text', () => {
    const srt = buildSrt([
      { start: 0, duration: 1, text: 'line1\nline2' },
      { start: 1, duration: 1, text: 'next' },
    ]);
    expect(srt).toContain('1\n00:00:00,000 --> 00:00:01,000\nline1\nline2\n\n2\n00:00:01,000 --> 00:00:02,000\nnext\n');
  });
  it('returns empty string for no segments', () => {
    expect(buildSrt([])).toBe('');
  });
});

describe('buildMarkdown', () => {
  const sum: Summary = {
    tldr: 'TLDR', keyPoints: ['甲', '乙'],
    chapters: [{ ts: 65, title: '正题', summary: '内容' }],
  };
  it('renders title, tldr, key points and chapters', () => {
    const md = buildMarkdown(sum, { title: 'My Video', url: 'https://www.youtube.com/watch?v=v1' });
    expect(md).toContain('# My Video');
    expect(md).toContain('https://www.youtube.com/watch?v=v1');
    expect(md).toContain('## 概述');
    expect(md).toContain('TLDR');
    expect(md).toContain('- 甲');
    expect(md).toContain('- 乙');
    expect(md).toContain('## 章节');
    expect(md).toContain('- [1:05] 正题 — 内容');
  });
  it('degraded rawText output dumps raw text without section headers', () => {
    const md = buildMarkdown({ tldr: '', keyPoints: [], chapters: [], rawText: 'RAW OUTPUT' }, { title: 'V' });
    expect(md).toContain('RAW OUTPUT');
    expect(md).toContain('# V');
    expect(md).not.toContain('## 章节');
    expect(md).not.toContain('## 要点');
  });
  it('chapter timestamps use fmtTs (h:mm:ss for >=1h)', () => {
    const md = buildMarkdown({ tldr: 't', keyPoints: [], chapters: [{ ts: 3725, title: 'c', summary: 's' }] }, { title: 'V' });
    expect(md).toContain('- [1:02:05] c — s');
  });
  it('verdict renders as quote line; absent verdict adds nothing', () => {
    const withV = buildMarkdown({ ...sum, verdict: '值得看：干货足' }, { title: 'V' });
    expect(withV).toContain('> 值得看：干货足');
    const without = buildMarkdown(sum, { title: 'V' });
    expect(without).not.toContain('> 值得看');
  });
});

describe('exportFilename', () => {
  it('sanitizes path-unsafe characters', () => {
    expect(exportFilename('ab/c?d e', 'md')).toBe('ab_c_d_e.md');
    expect(exportFilename('BV1-c100', 'srt')).toBe('BV1-c100.srt');
  });
  it('prefixes a sanitized title; unicode titles survive', () => {
    expect(exportFilename('v1', 'md', 'My Video!')).toBe('My_Video-v1.md');
    expect(exportFilename('BV1', 'srt', '测试 视频')).toBe('测试_视频-BV1.srt');
    expect(exportFilename('v1', 'md', '')).toBe('v1.md');
  });
  it('strips unsafe title chars and truncates long titles', () => {
    expect(exportFilename('v1', 'md', 'a<b>c:d"e/f\\g|h?i*j')).toBe('a_b_c_d_e_f_g_h_i_j-v1.md');
    const long = 'x'.repeat(100);
    expect(exportFilename('v1', 'md', long)).toBe(`${'x'.repeat(60)}-v1.md`);
  });
});

describe('handleExport', () => {
  it('srt: uses transcript store without refetching', async () => {
    putTranscript(transcriptKey('youtube', 'v1'), tr);
    const d = deps();
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'srt' }, d);
    expect(r).toMatchObject({ ok: true, filename: 'Test_Video-v1.srt' });
    if (r.ok) expect(r.content).toContain('00:00:00,000 --> 00:00:02,000');
    expect(d.fetchTranscript).not.toHaveBeenCalled();
  });
  it('srt: refetches transcript on store miss and writes back', async () => {
    const d = deps();
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'srt' }, d);
    expect(r.ok).toBe(true);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1);
    const r2 = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'srt' }, d);
    expect(r2.ok).toBe(true);
    expect(d.fetchTranscript).toHaveBeenCalledTimes(1); // store 命中
  });
  it('srt: NO_CAPTIONS on empty transcript', async () => {
    const empty: TranscriptResult = { videoId: 'v1', title: 'T', trackKind: 'auto', segments: [] };
    const d = deps({ fetchTranscript: async () => empty });
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'srt' }, d);
    expect(r).toMatchObject({ ok: false, code: 'NO_CAPTIONS' });
  });
  it('md: exports cached summary after handleSummarize', async () => {
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'md' }, d);
    expect(r).toMatchObject({ ok: true, filename: 'Test_Video-v1.md' });
    if (r.ok) {
      expect(r.content).toContain('# Test Video'); // title 来自 transcript
      expect(r.content).toContain('TLDR');
      expect(r.content).toContain('- [0:00] 开场 — 介绍');
      expect(r.content).toContain('https://www.youtube.com/watch?v=v1');
    }
  });
  it('md: prefers req.title over transcript title', async () => {
    const d = deps();
    await handleSummarize({ source: 'youtube', videoId: 'v1' }, d);
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'md', title: 'Page Title' }, d);
    if (r.ok) expect(r.content).toContain('# Page Title');
  });
  it('md: bilibili filename includes cid and url', async () => {
    const d = deps();
    await handleSummarize({ source: 'bilibili', videoId: 'BV1', cid: 100 }, d);
    const r = await handleExport({ source: 'bilibili', videoId: 'BV1', cid: 100, kind: 'md' }, d);
    expect(r).toMatchObject({ ok: true, filename: 'Test_Video-BV1-c100.md' });
    if (r.ok) expect(r.content).toContain('https://www.bilibili.com/video/BV1');
  });
  it('md: cache miss asks user to summarize first', async () => {
    const d = deps();
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'md' }, d);
    expect(r).toMatchObject({ ok: false, code: 'FETCH_FAILED', message: '请先生成总结' });
  });
  it('md: 无元数据的旧缓存视为未生成', async () => {
    const storage = fakeStorage();
    await storage.set({ 'sum:youtube:v1:nano:nano:zh': { tldr: 'OLD', keyPoints: [], chapters: [] } });
    const d = deps({ storage });
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'md' }, d);
    expect(r).toMatchObject({ ok: false, code: 'FETCH_FAILED', message: '请先生成总结' });
  });
  it('rejects unknown kind', async () => {
    const d = deps();
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'txt' as any }, d);
    expect(r).toMatchObject({ ok: false, code: 'FETCH_FAILED', message: '未知导出类型' });
    expect(d.fetchTranscript).not.toHaveBeenCalled();
  });
  it('maps fetch errors to {ok:false, code}', async () => {
    const d = deps({ fetchTranscript: async () => { const e = new Error('x'); (e as any).code = 'NEED_LOGIN'; throw e; } });
    const r = await handleExport({ source: 'youtube', videoId: 'v1', kind: 'srt' }, d);
    expect(r).toMatchObject({ ok: false, code: 'NEED_LOGIN' });
  });
});
