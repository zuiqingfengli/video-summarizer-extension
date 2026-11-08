// 向量检索选段：把字幕切成块 → 与问题向量做余弦相似度 → 预算内挑最相关的块，
// 再按时间顺序装配。与 BM25（qa-prompt.selectQaContext）互补：BM25 强在精确词命中，
// 向量强在同义/改写；由调用方按设置选择，embedding 失败自动退回 BM25。
import type { TranscriptSegment } from '../types';
import { fmtTs } from './transcript';

export interface EmbedChunk {
  start: number;
  end: number;
  text: string;
}

export const CHUNK_TARGET_CHARS = 1200; // 每块目标字符（够语义、又不至于太粗）
export const CHUNK_MAX = 200;           // 单视频最多分块数（防长视频爆量）

// 纯字符贪心切块：按时间升序累积，超过目标字符即落一块，块内每行带 [ts] 前缀。
export function chunkSegmentsForEmbedding(
  segments: TranscriptSegment[],
  targetChars = CHUNK_TARGET_CHARS,
  maxChunks = CHUNK_MAX,
): EmbedChunk[] {
  const chunks: EmbedChunk[] = [];
  let cur: TranscriptSegment[] = [];
  let len = 0;
  const flush = () => {
    if (!cur.length) return;
    const first = cur[0];
    const last = cur[cur.length - 1];
    chunks.push({
      start: first.start,
      end: last.start + (Number(last.duration) || 0),
      text: cur.map(s => `[${fmtTs(s.start)}] ${s.text}`).join('\n'),
    });
    cur = [];
    len = 0;
  };
  for (const s of segments) {
    const t = String(s?.text ?? '');
    if (!t) continue;
    if (len > 0 && len + t.length > targetChars) flush();
    cur.push(s);
    len += t.length;
  }
  flush();
  return chunks.slice(0, maxChunks);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export interface EmbeddingContextOptions {
  chunks: EmbedChunk[];
  queryVec: number[];
  chunkVecs: number[][];
  maxChars: number;
  marker: string;
}

// 按相似度降序装入预算，再按时间顺序拼接；有块被丢弃则追加截断标记。
export function selectContextByEmbedding(opts: EmbeddingContextOptions): string {
  const { chunks, queryVec, chunkVecs, maxChars, marker } = opts;
  if (!chunks.length) return '';
  const scored = chunks.map((_, i) => ({
    i,
    score: Array.isArray(chunkVecs[i]) ? cosineSimilarity(queryVec, chunkVecs[i]) : Number.NEGATIVE_INFINITY,
  }));
  scored.sort((a, b) => b.score - a.score);
  const keep = new Set<number>();
  let used = 0;
  let dropped = false;
  for (const { i } of scored) {
    const len = chunks[i].text.length + 1;
    if (used + len > maxChars) { dropped = true; continue; }
    keep.add(i);
    used += len;
  }
  const picked = chunks.filter((_, i) => keep.has(i)).sort((a, b) => a.start - b.start);
  let out = picked.map(c => c.text).join('\n');
  if (!out) {
    // 单块就超预算的极端情况：退回第一块截断
    out = chunks[0].text.slice(0, maxChars);
    dropped = true;
  }
  return dropped ? out + marker : out;
}
