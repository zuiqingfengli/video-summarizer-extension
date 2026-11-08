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

// 上下文 token 预估（路由用）：CJK/全角≈0.6 token/字（实测更接近服务端分词），
// 其余≈4 字符/token。与 usage.estimateTokens（统计口径 cjk=1）不同——这里用于
// 判断「单次调用会不会撞模型上下文」，宁可略保守也不要先发一次注定溢出的请求。
export function estimateCtxTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 0.6 + other / 4);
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
