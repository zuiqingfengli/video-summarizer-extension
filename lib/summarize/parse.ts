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
  let prev = -1;
  // 吸附后强制递增：LLM 偶发把多个章节钉在同一时间戳（如片尾密集段）——
  // 重复/回退的顺移到前章之后的最近片段起点，保证可区分可跳转
  const chapters = s.chapters.map(c => {
    let ts = snap(c.ts);
    if (ts <= prev) ts = starts.find(x => x > prev) ?? ts;
    prev = ts;
    return { ...c, ts };
  });
  return { ...s, chapters };
}
