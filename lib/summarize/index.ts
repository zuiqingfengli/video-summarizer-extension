import type { LLMProvider, ProgressReporter, Prompt, Summary, TranscriptResult, TranscriptSegment } from '../types';
import { VideoSummaryError } from '../types';
import { CHUNK_MAX, SINGLE_CALL_MAX, chunkSegments, formatSegments } from './transcript';
import { buildFinalPrompt, buildNotesPrompt, buildReducePrompt, buildRepairPrompt } from './prompt';
import { parseSummaryJson, snapChapters } from './parse';

interface Limits { singleCallMax: number; chunkMax: number }
const DEFAULT_LIMITS: Limits = { singleCallMax: SINGLE_CALL_MAX, chunkMax: CHUNK_MAX };

export interface SummarizeOpts {
  customPrompt?: string;          // 附加到最终总结的要求
  onProgress?: ProgressReporter;  // 阶段进度（transcript 由调用方上报）
  onDelta?: (text: string) => void; // 最终总结的流式增量（provider 不支持则退化 complete）
}

export async function summarizeTranscript(
  provider: LLMProvider, t: TranscriptResult, lang: 'zh' | 'en',
  limits: Partial<Limits> = {}, opts: SummarizeOpts = {},
): Promise<Summary> {
  if (!t.segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
  const { singleCallMax, chunkMax } = { ...DEFAULT_LIMITS, ...limits };
  // 最终一次调用：有流式实现且上层要了 delta 就走 stream，否则 complete。
  // 流式是感知增强而非必需——端点不支持/中途断流时静默回退 complete 保住结果
  const runFinal = async (prompt: Prompt): Promise<string> => {
    if (opts.onDelta && provider.stream) {
      try { return await provider.stream(prompt, opts.onDelta); }
      catch (e) {
        console.warn('[vs-summarize] 流式调用失败，回退普通调用:', e);
        return provider.complete(prompt);
      }
    }
    return provider.complete(prompt);
  };
  const final = (prompt: Prompt, segs: TranscriptSegment[]) =>
    callAndParse(provider, runFinal, prompt, segs, lang);

  const full = formatSegments(t.segments);
  if (full.length <= singleCallMax) {
    opts.onProgress?.({ stage: 'reduce' });
    try {
      return await final(buildFinalPrompt(full, lang, opts.customPrompt), t.segments);
    } catch (e) {
      // 模型上下文溢出（如 DeepSeek 64k token 装不下长中文字幕）：降级分段路径
      // 缩小单请求体积再试；full 本身不超 chunkMax 时切块无意义直接抛
      if (!isContextOverflow(e) || full.length <= chunkMax) throw e;
      console.warn('[vs-summarize] 单请求超模型上下文，降级分段总结:', e);
    }
  }
  const chunks = chunkSegments(t.segments, chunkMax);
  // 只切出 1 块时等价于单次调用，跳过 notes+reduce 节省两次请求
  if (chunks.length === 1) {
    opts.onProgress?.({ stage: 'reduce' });
    return final(buildFinalPrompt(chunks[0].text, lang, opts.customPrompt), t.segments);
  }
  // notes 分批并发：长视频从 N 次串行降为 N/3 轮；限流 3 防端点/本地模型被打爆。
  // allSettled：单块失败（限流/超时）不整盘崩——降级为该块原文截断进 reduce
  const CONCURRENCY = 3;
  const notes: string[] = [];
  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    const batch = chunks.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(batch.map((c, j) =>
      provider.complete(buildNotesPrompt(c, i + j + 1, chunks.length, lang))));
    for (let k = 0; k < settled.length; k++) {
      const r = settled[k];
      if (r.status === 'fulfilled') notes.push(r.value);
      else {
        console.warn(`[vs-summarize] 第${i + k + 1}块笔记失败，降级为原文:`, r.reason);
        notes.push(batch[k].text.slice(0, 3000));
      }
    }
    opts.onProgress?.({ stage: 'notes', i: notes.length, n: chunks.length });
  }
  opts.onProgress?.({ stage: 'reduce' });
  return final(buildReducePrompt(notes.join('\n\n'), lang, opts.customPrompt), t.segments);
}

// BYOK 网关/小上下文模型对超长输入报 context/maximum/token 类错误——
// 命中即走分段降级（网络类错误不含这些词，不误判）
const isContextOverflow = (e: any) =>
  /context|maximum|tokens?|too (long|large|many|big)/i.test(String(e?.message ?? ''));

// 合法但语义为空的 JSON（'{}' 等，内容过滤/模型跑偏 schema 的常见失败模式）
// 不算解析成功，走 repair→degrade 路径，避免把空结果当真结果缓存
function tryParse(raw: string, segs: TranscriptSegment[]): Summary {
  const s = snapChapters(parseSummaryJson(raw), segs);
  if (!s.tldr && !s.keyPoints.length && !s.chapters.length) throw new Error('empty summary');
  return s;
}

// callLLM 封装最终调用（complete 或 stream）；repair 始终走 complete（短调用流式无意义）
async function callAndParse(
  provider: LLMProvider, callLLM: (prompt: Prompt) => Promise<string>,
  prompt: Prompt, segs: TranscriptSegment[], lang: 'zh' | 'en',
): Promise<Summary> {
  const raw = await callLLM(prompt);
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
