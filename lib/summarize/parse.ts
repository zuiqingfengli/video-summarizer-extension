import type { Chapter, Summary, TranscriptSegment } from '../types';

// JSON.parse 失败时兜底：截取首个 '{' 到末个 '}' 再试一次，仍失败则抛原始错误
export function parseJsonLenient(text: string): any {
  try {
    return JSON.parse(text);
  } catch (e) {
    const start = text.indexOf('{'), end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw e;
  }
}

export function parseSummaryJson(raw: string): Summary {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const j = parseJsonLenient(cleaned);
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    throw new Error('summary JSON top level must be an object');
  }
  const chapters: Chapter[] = (Array.isArray(j.chapters) ? j.chapters : [])
    .filter((c: any) => c && typeof c === 'object')
    .map((c: any) => ({
      ts: Number(c.ts) || 0,
      title: String(c.title ?? ''),
      summary: String(c.summary ?? ''),
    }));
  return {
    verdict: j.verdict ? String(j.verdict) : undefined,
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
