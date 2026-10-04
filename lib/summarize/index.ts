import type { LLMProvider, Prompt, Summary, TranscriptResult, TranscriptSegment } from '../types';
import { VideoSummaryError } from '../types';
import { CHUNK_MAX, SINGLE_CALL_MAX, chunkSegments, formatSegments } from './transcript';
import { buildFinalPrompt, buildNotesPrompt, buildReducePrompt, buildRepairPrompt } from './prompt';
import { parseSummaryJson, snapChapters } from './parse';

interface Limits { singleCallMax: number; chunkMax: number }
const DEFAULT_LIMITS: Limits = { singleCallMax: SINGLE_CALL_MAX, chunkMax: CHUNK_MAX };

export async function summarizeTranscript(
  provider: LLMProvider, t: TranscriptResult, lang: 'zh' | 'en', limits: Partial<Limits> = {},
): Promise<Summary> {
  if (!t.segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
  const { singleCallMax, chunkMax } = { ...DEFAULT_LIMITS, ...limits };
  const full = formatSegments(t.segments);
  if (full.length <= singleCallMax) {
    return callAndParse(provider, buildFinalPrompt(full, lang), t.segments, lang);
  }
  const chunks = chunkSegments(t.segments, chunkMax);
  // 只切出 1 块时等价于单次调用，跳过 notes+reduce 节省两次请求
  if (chunks.length === 1) {
    return callAndParse(provider, buildFinalPrompt(chunks[0].text, lang), t.segments, lang);
  }
  // notes 分批并发：长视频从 N 次串行降为 N/3 轮；限流 3 防端点/本地模型被打爆
  const CONCURRENCY = 3;
  const notes: string[] = [];
  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    const batch = chunks.slice(i, i + CONCURRENCY);
    notes.push(...await Promise.all(batch.map((c, j) =>
      provider.complete(buildNotesPrompt(c, i + j + 1, chunks.length, lang)))));
  }
  return callAndParse(provider, buildReducePrompt(notes.join('\n\n'), lang), t.segments, lang);
}

// 合法但语义为空的 JSON（'{}' 等，内容过滤/模型跑偏 schema 的常见失败模式）
// 不算解析成功，走 repair→degrade 路径，避免把空结果当真结果缓存
function tryParse(raw: string, segs: TranscriptSegment[]): Summary {
  const s = snapChapters(parseSummaryJson(raw), segs);
  if (!s.tldr && !s.keyPoints.length && !s.chapters.length) throw new Error('empty summary');
  return s;
}

async function callAndParse(provider: LLMProvider, prompt: Prompt, segs: TranscriptSegment[], lang: 'zh' | 'en'): Promise<Summary> {
  const raw = await provider.complete(prompt);
  const degraded: Summary = { tldr: '', keyPoints: [], chapters: [], rawText: raw };
  try {
    return tryParse(raw, segs);
  } catch {
    let raw2: string;
    try {
      raw2 = await provider.complete(buildRepairPrompt(raw, lang));
    } catch {
      return degraded; // repair 调用本身失败（网络异常等）同样降级
    }
    try {
      return tryParse(raw2, segs);
    } catch {
      return degraded;
    }
  }
}
