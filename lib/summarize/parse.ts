import type { Chapter, Summary, TranscriptSegment } from '../types';

export function parseSummaryJson(raw: string): Summary {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const j = JSON.parse(cleaned);
  const chapters: Chapter[] = (Array.isArray(j.chapters) ? j.chapters : []).map((c: any) => ({
    ts: Number(c.ts) || 0,
    title: String(c.title ?? ''),
    summary: String(c.summary ?? ''),
  }));
  return {
    tldr: String(j.tldr ?? ''),
    keyPoints: (Array.isArray(j.keyPoints) ? j.keyPoints : []).map(String),
    chapters,
  };
}

export function snapChapters(s: Summary, segs: TranscriptSegment[]): Summary {
  const starts = segs.map(x => x.start);
  if (!starts.length) return s;
  const snap = (t: number) => starts.reduce((a, b) => (Math.abs(b - t) < Math.abs(a - t) ? b : a));
  return { ...s, chapters: s.chapters.map(c => ({ ...c, ts: snap(c.ts) })) };
}
