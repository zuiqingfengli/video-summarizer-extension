import type { LLMProvider, Prompt, Summary, TranscriptResult, TranscriptSegment } from '../types';
import { CHUNK_MAX, SINGLE_CALL_MAX, chunkSegments, formatSegments } from './transcript';
import { buildFinalPrompt, buildNotesPrompt, buildReducePrompt, buildRepairPrompt } from './prompt';
import { parseSummaryJson, snapChapters } from './parse';

interface Limits { singleCallMax: number; chunkMax: number }
const DEFAULT_LIMITS: Limits = { singleCallMax: SINGLE_CALL_MAX, chunkMax: CHUNK_MAX };

export async function summarizeTranscript(
  provider: LLMProvider, t: TranscriptResult, lang: 'zh' | 'en', limits: Partial<Limits> = {},
): Promise<Summary> {
  const { singleCallMax, chunkMax } = { ...DEFAULT_LIMITS, ...limits };
  const full = formatSegments(t.segments);
  if (full.length <= singleCallMax) {
    return callAndParse(provider, buildFinalPrompt(full, lang), t.segments, lang);
  }
  const chunks = chunkSegments(t.segments, chunkMax);
  const notes: string[] = [];
  for (const [i, c] of chunks.entries()) {
    notes.push(await provider.complete(buildNotesPrompt(c, i + 1, chunks.length, lang)));
  }
  return callAndParse(provider, buildReducePrompt(notes.join('\n\n'), lang), t.segments, lang);
}

async function callAndParse(provider: LLMProvider, prompt: Prompt, segs: TranscriptSegment[], lang: 'zh' | 'en'): Promise<Summary> {
  const raw = await provider.complete(prompt);
  try {
    return snapChapters(parseSummaryJson(raw), segs);
  } catch {
    const raw2 = await provider.complete(buildRepairPrompt(raw, lang));
    try {
      return snapChapters(parseSummaryJson(raw2), segs);
    } catch {
      return { tldr: '', keyPoints: [], chapters: [], rawText: raw };
    }
  }
}
