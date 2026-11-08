import type { TranscriptSegment } from './types';
import { md5 } from './extractors/bilibili-wbi';

// transcript 内容指纹：把每段「起点 + 文本」拼起来取 md5 前缀。
// 用途：总结缓存的内容自校验——同一 videoId 被换源/改字幕（字幕内容变了）时，
// 旧的总结缓存不应再被当作"同一份内容"的产物复用。指纹只依赖字幕文本本身，
// 与生成器/语言/prompt 无关，故可作为内容身份的稳定摘要。
export function fingerprintTranscript(segments: TranscriptSegment[]): string {
  const basis = segments
    .map(s => `${Number(s.start) || 0}|${String(s.text ?? '').trim()}`)
    .join('\n');
  return md5(basis).slice(0, 12);
}
