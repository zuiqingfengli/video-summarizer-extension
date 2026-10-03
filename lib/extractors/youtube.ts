import { TranscriptResult, TranscriptSegment, VideoSummaryError } from '../types';

export interface CaptionTrack { baseUrl: string; languageCode: string; kind?: string; name?: string }

export function parseJson3(j: any): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  const events = Array.isArray(j?.events) ? j.events : [];
  for (const e of events) {
    if (!Array.isArray(e?.segs)) continue;
    const text = e.segs.map((s: any) => s?.utf8 ?? '').join('').replace(/\s+/g, ' ').trim();
    if (text) out.push({ start: (e.tStartMs ?? 0) / 1000, duration: (e.dDurationMs ?? 0) / 1000, text });
  }
  return out;
}

export function extractJsonObject(text: string, marker: string): any | null {
  let idx = -1;
  // marker 可能在页面中出现多次（先引用后赋值），首个命中解析失败时继续找下一个
  while ((idx = text.indexOf(marker, idx + 1)) !== -1) {
    const start = text.indexOf('{', idx + marker.length);
    if (start === -1) return null; // 其后无任何 '{'，更晚的出现也不会有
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
        try { return JSON.parse(text.slice(start, i + 1)); } catch { break; }
      }
    }
  }
  return null;
}

export function getCaptionTracks(playerResponse: any): CaptionTrack[] {
  const tracks = playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  return Array.isArray(tracks) ? tracks : [];
}

export function pickTrack(tracks: CaptionTrack[], prefLang?: string): CaptionTrack | null {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const uploaded = tracks.filter(t => t.kind !== 'asr');
  const pool = uploaded.length ? uploaded : tracks;
  if (prefLang) {
    const hit = pool.find(t => t.languageCode === prefLang || t.languageCode?.startsWith(prefLang));
    if (hit) return hit;
  }
  return pool[0];
}

export async function fetchYouTubeTranscript(
  videoId: string, title: string, tracks: CaptionTrack[], prefLang?: string,
  fetcher: typeof fetch = fetch,
): Promise<TranscriptResult> {
  const track = pickTrack(tracks, prefLang);
  if (!track) throw new VideoSummaryError('NO_CAPTIONS', '该视频没有可用字幕');
  const sep = track.baseUrl.includes('?') ? '&' : '?';
  const res = await fetcher(`${track.baseUrl}${sep}fmt=json3`);
  if (!res.ok) throw new VideoSummaryError('FETCH_FAILED', `字幕请求失败 ${res.status}`);
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new VideoSummaryError('FETCH_FAILED', '字幕响应解析失败');
  }
  const segments = parseJson3(json);
  if (!segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
  return {
    videoId, title, segments,
    trackKind: track.kind === 'asr' ? 'auto' : 'uploaded',
    language: track.languageCode,
  };
}
