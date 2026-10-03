import { browser } from 'wxt/browser';
import type { Settings, Summary, TranscriptResult, VideoRef } from './types';
import { VideoSummaryError } from './types';
import { getSettings } from './settings';
import { cacheKey, getCached, setCached } from './cache';
import { resolveProvider } from './llm/router';
import { fetchYouTubeTranscript, type CaptionTrack } from './extractors/youtube';
import { fetchBilibiliTranscript } from './extractors/bilibili';
import { summarizeTranscript } from './summarize';

export interface SummarizeRequest extends VideoRef {
  regenerate?: boolean;
  tracks?: CaptionTrack[];   // YouTube: content script 已从页面收集
}
export type SummarizeResponse =
  | { ok: true; summary: Summary; fromCache?: boolean }
  | { ok: false; code: string; message: string };

export interface Deps {
  fetchTranscript: (req: SummarizeRequest, settings: Settings) => Promise<TranscriptResult>;
  getSettings: () => Promise<Settings>;
  resolveProvider: typeof resolveProvider;
  storage: Pick<typeof browser.storage.local, 'get' | 'set'>;
}

export const defaultFetchTranscript: Deps['fetchTranscript'] = async (req, settings) => {
  if (req.source === 'youtube') {
    return fetchYouTubeTranscript(req.videoId, req.title ?? '', req.tracks ?? [], settings.summaryLanguage);
  }
  if (!req.cid) throw new VideoSummaryError('FETCH_FAILED', '缺少 B站 cid');
  return fetchBilibiliTranscript(req.videoId, req.cid);
};

export async function handleSummarize(req: SummarizeRequest, deps?: Partial<Deps>): Promise<SummarizeResponse> {
  const d: Deps = {
    fetchTranscript: deps?.fetchTranscript ?? defaultFetchTranscript,
    getSettings: deps?.getSettings ?? getSettings,
    resolveProvider: deps?.resolveProvider ?? resolveProvider,
    storage: deps?.storage ?? browser.storage.local,
  };
  try {
    const settings = await d.getSettings();
    const provider = await d.resolveProvider(settings);
    const key = cacheKey({
      source: req.source, videoId: req.videoId,
      provider: provider.id,
      model: provider.id === 'byok' ? settings.model : provider.id,
      lang: settings.summaryLanguage,
    });
    if (!req.regenerate) {
      const hit = await getCached(key, d.storage);
      if (hit) return { ok: true, summary: hit, fromCache: true };
    }
    const transcript = await d.fetchTranscript(req, settings);
    const summary = await summarizeTranscript(provider, transcript, settings.summaryLanguage);
    await setCached(key, summary, d.storage);
    return { ok: true, summary };
  } catch (e: any) {
    const code = e instanceof VideoSummaryError ? e.code : (e?.code ?? 'FETCH_FAILED');
    return { ok: false, code, message: String(e?.message ?? e) };
  }
}
