import { TranscriptResult, TranscriptSegment, VideoSummaryError } from '../types';

export interface CaptionTrack { baseUrl: string; languageCode: string; kind?: string; name?: string }

export function parseJson3(j: any): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  for (const e of j?.events ?? []) {
    if (!e.segs) continue;
    const text = e.segs.map((s: any) => s.utf8 ?? '').join('').replace(/\s+/g, ' ').trim();
    if (text) out.push({ start: (e.tStartMs ?? 0) / 1000, duration: (e.dDurationMs ?? 0) / 1000, text });
  }
  return out;
}

export function extractJsonObject(text: string, marker: string): any | null {
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const start = text.indexOf('{', idx);
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

export function getCaptionTracks(playerResponse: any): CaptionTrack[] {
  return playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
}

export function pickTrack(tracks: CaptionTrack[], prefLang?: string): CaptionTrack | null {
  if (!tracks.length) return null;
  const uploaded = tracks.filter(t => t.kind !== 'asr');
  const pool = uploaded.length ? uploaded : tracks;
  if (prefLang) {
    const hit = pool.find(t => t.languageCode === prefLang || t.languageCode?.startsWith(prefLang));
    if (hit) return hit;
  }
  return pool[0];
}

export async function fetchYouTubeTranscript(
  videoId: string, title: string, tracks: CaptionTrack[], prefLang: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<TranscriptResult> {
  const track = pickTrack(tracks, prefLang);
  if (!track) throw new VideoSummaryError('NO_CAPTIONS', '该视频没有可用字幕');
  const sep = track.baseUrl.includes('?') ? '&' : '?';
  const res = await fetcher(`${track.baseUrl}${sep}fmt=json3`);
  if (!res.ok) throw new VideoSummaryError('FETCH_FAILED', `字幕请求失败 ${res.status}`);
  const segments = parseJson3(await res.json());
  if (!segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
  return {
    videoId, title, segments,
    trackKind: track.kind === 'asr' ? 'auto' : 'uploaded',
    language: track.languageCode,
  };
}
