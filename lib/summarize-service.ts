import { browser } from 'wxt/browser';
import type { Settings, Summary, TranscriptResult, VideoRef } from './types';
import { VideoSummaryError } from './types';
import { getSettings } from './settings';
import { cacheKey, getCached, setCached } from './cache';
import { resolveProvider, providerKeyHint } from './llm/router';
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

const ERROR_CODES = new Set(['NO_CAPTIONS', 'NEED_LOGIN', 'NO_PROVIDER', 'FETCH_FAILED', 'LLM_FAILED']);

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
    // 缓存键身份从 settings 推导，不探测 provider——缓存命中不应依赖 provider 存活
    const hint = providerKeyHint(settings);
    // B站多 P 视频共享 bvid，cid 必须并入缓存键，否则分 P 互相串缓存
    const vid = req.source === 'bilibili' && req.cid ? `${req.videoId}-c${req.cid}` : req.videoId;
    const key = cacheKey({
      source: req.source, videoId: vid,
      provider: hint.provider, model: hint.model, lang: settings.summaryLanguage,
    });
    if (!req.regenerate) {
      const hit = await getCached(key, d.storage);
      if (hit) return { ok: true, summary: hit, fromCache: true };
    }
    const provider = await d.resolveProvider(settings);
    const transcript = await d.fetchTranscript(req, settings);
    const summary = await summarizeTranscript(provider, transcript, settings.summaryLanguage);
    // 降级结果（rawText）可能是瞬时故障导致，不缓存——下次打开应重试
    // setCached 失败（配额满/序列化错误）不应把成功结果变成报错
    if (!summary.rawText) await setCached(key, summary, d.storage).catch(() => {});
    return { ok: true, summary };
  } catch (e: any) {
    const code = e instanceof VideoSummaryError ? e.code
      : (typeof e?.code === 'string' && ERROR_CODES.has(e.code) ? e.code : 'FETCH_FAILED');
    return { ok: false, code, message: String(e?.message ?? e) };
  }
}
