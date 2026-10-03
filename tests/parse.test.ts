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
  it('throws on garbage', () => {
    expect(() => parseSummaryJson('not json')).toThrow();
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
});
