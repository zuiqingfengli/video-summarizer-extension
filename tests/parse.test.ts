import { describe, it, expect } from 'vitest';
import { parseSummaryJson, snapChapters } from '../lib/summarize/parse';

const valid = JSON.stringify({
  tldr: 'T', keyPoints: ['a', 'b'],
  chapters: [{ ts: 90, title: 'c1', summary: 's1' }],
});

describe('parseSummaryJson', () => {
  it('parses plain json', () => {
    const s = parseSummaryJson(valid);
    expect(s.tldr).toBe('T');
    expect(s.chapters[0].ts).toBe(90);
  });
  it('strips markdown fences', () => {
    expect(parseSummaryJson('```json\n' + valid + '\n```').keyPoints).toEqual(['a', 'b']);
  });
  it('tolerates missing fields', () => {
    expect(parseSummaryJson('{}')).toEqual({ tldr: '', keyPoints: [], chapters: [] });
  });
  it('throws on non-object top level', () => {
    expect(() => parseSummaryJson('null')).toThrow();
    expect(() => parseSummaryJson('[1,2,3]')).toThrow();
    expect(() => parseSummaryJson('"text"')).toThrow();
    expect(() => parseSummaryJson('42')).toThrow();
    expect(() => parseSummaryJson('true')).toThrow();
  });
  it('recovers json object embedded in surrounding prose', () => {
    expect(parseSummaryJson('前面废话 {"tldr":"x"} 后面废话').tldr).toBe('x');
  });
  it('filters non-object chapter entries', () => {
    const s = parseSummaryJson('{"chapters":[null,{"ts":5,"title":"a","summary":"b"},"x",42]}');
    expect(s.chapters).toEqual([{ ts: 5, title: 'a', summary: 'b' }]);
  });
  it('throws on garbage', () => {
    expect(() => parseSummaryJson('not json')).toThrow();
    expect(() => parseSummaryJson('前面废话，没有对象')).toThrow();
  });
  it('parses optional verdict field', () => {
    const s = parseSummaryJson(JSON.stringify({ verdict: '值得看：信息密度高', tldr: 'T', keyPoints: [], chapters: [] }));
    expect(s.verdict).toBe('值得看：信息密度高');
  });
  it('missing verdict → undefined（旧格式输出兼容）', () => {
    expect(parseSummaryJson(valid).verdict).toBeUndefined();
  });
  it('non-string verdict coerced to string', () => {
    expect(parseSummaryJson('{"verdict":123,"tldr":"T","keyPoints":[],"chapters":[]}').verdict).toBe('123');
  });
});

describe('snapChapters', () => {
  it('snaps ts to nearest segment start', () => {
    const segs = [{ start: 0, duration: 1, text: '' }, { start: 60, duration: 1, text: '' }, { start: 120, duration: 1, text: '' }];
    const s = snapChapters({ tldr: '', keyPoints: [], chapters: [{ ts: 91, title: 'x', summary: '' }] }, segs);
    expect(s.chapters[0].ts).toBe(120);
  });
  it('empty segments → unchanged chapters', () => {
    const s = snapChapters({ tldr: '', keyPoints: [], chapters: [{ ts: 91, title: 'x', summary: '' }] }, []);
    expect(s.chapters[0].ts).toBe(91);
  });
  it('吸附到同一片段的相邻章节 → 顺移保持递增（片尾密集段场景）', () => {
    const segs = [0, 30, 60, 90, 120].map(start => ({ start, duration: 1, text: '' }));
    const s = snapChapters({ tldr: '', keyPoints: [], chapters: [
      { ts: 119, title: 'a', summary: '' },
      { ts: 120, title: 'b', summary: '' },
      { ts: 121, title: 'c', summary: '' },
    ] }, segs);
    // 三章都吸附 120 → 后两章顺移到无（已是末尾）→ 保留 120；前半可用片段时则分散
    const segs2 = [0, 30, 60, 90, 120, 150, 180].map(start => ({ start, duration: 1, text: '' }));
    const s2 = snapChapters({ tldr: '', keyPoints: [], chapters: [
      { ts: 119, title: 'a', summary: '' },
      { ts: 120, title: 'b', summary: '' },
      { ts: 121, title: 'c', summary: '' },
    ] }, segs2);
    expect(s2.chapters.map(c => c.ts)).toEqual([120, 150, 180]);
    expect(s.chapters.map(c => c.ts)).toEqual([120, 120, 120]);
  });
});
