import type { TranscriptSegment } from '../types';

export const SINGLE_CALL_MAX = 80_000; // 字符数低于此值单次调用
export const CHUNK_MAX = 24_000;       // map-reduce 每块字符上限

export interface TranscriptChunk { start: number; text: string }

export function fmtTs(sec: number): string {
  const s = Number.isFinite(sec) ? Math.max(0, Math.floor(sec)) : 0;
  const m = Math.floor(s / 60), h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0'), ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

export function formatSegments(segs: TranscriptSegment[]): string {
  return segs.map(s => `[${fmtTs(s.start)}] ${s.text.replace(/\s+/g, ' ').trim()}`).join('\n');
}

// P1 简化：纯字符贪心切块（假设输入按时间升序），语义边界切块留待后续版本
export function chunkSegments(segs: TranscriptSegment[], maxChars = CHUNK_MAX): TranscriptChunk[] {
  const chunks: TranscriptChunk[] = [];
  let cur: TranscriptSegment[] = [], len = 0;
  for (const s of segs) {
    const lineLen = s.text.length + 12;
    if (len + lineLen > maxChars && cur.length) {
      chunks.push({ start: cur[0].start, text: formatSegments(cur) });
      cur = []; len = 0;
    }
    cur.push(s); len += lineLen;
  }
  if (cur.length) chunks.push({ start: cur[0].start, text: formatSegments(cur) });
  return chunks;
}
