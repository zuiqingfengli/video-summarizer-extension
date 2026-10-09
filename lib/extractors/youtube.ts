import { type TranscriptResult, type TranscriptSegment, VideoSummaryError } from '../types';
import type { CaptionTrack } from '../types';

// CaptionTrack 已上提至 types.ts（跨上下文契约）；此处 re-export 保持既有 import 路径不变
export type { CaptionTrack };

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

function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
    if (e === 'amp') return '&'; if (e === 'lt') return '<'; if (e === 'gt') return '>';
    if (e === 'quot') return '"'; if (e === 'apos') return "'"; if (e === 'nbsp') return ' ';
    if (e.startsWith('#x') || e.startsWith('#X')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return m;
  });
}

// 播放器自身请求的字幕是 srv3/XML 格式（<text start dur>），不是 json3——
// 截获其响应体时需要对应的解析器
export function parseTimedXml(xml: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  for (const m of xml.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) {
    const attrs = m[1];
    const start = Number(attrs.match(/\bstart="([\d.]+)"/)?.[1]);
    if (!Number.isFinite(start)) continue;
    const dur = Number(attrs.match(/\bdur="([\d.]+)"/)?.[1] ?? 0);
    const text = decodeXmlEntities(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (text) out.push({ start, duration: Number.isFinite(dur) ? dur : 0, text });
  }
  return out;
}

export function extractJsonObject(text: string, marker: string): any | null {
  let idx = -1;
  // marker 可能在页面中出现多次（先引用后赋值），首个命中解析失败时继续找下一个
  for (;;) {
    idx = text.indexOf(marker, idx + 1);
    if (idx === -1) return null;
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

// baseUrl 可能自带 fmt=srv3，再追加 fmt=json3 会参数重复被 YouTube 忽略而返回 XML——
// 必须先删掉旧 fmt 再设置 json3。
export function json3Url(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    u.searchParams.delete('fmt');
    u.searchParams.set('fmt', 'json3');
    return u.toString();
  } catch {
    // 非法 URL 保底：手工去 fmt 再追加
    const clean = baseUrl.replace(/([?&])fmt=[^&]*&?/g, (_m, p1) => (p1 === '?' ? '?' : ''));
    return `${clean}${clean.includes('?') ? '&' : '?'}fmt=json3`;
  }
}

// Innertube get_transcript：transcript params token 在 playerResponse 的
// engagementPanels 里（播放器"显示文字稿"面板的数据源）。timedtext 被 PO Token
// 放空时的替代路线。
export function getTranscriptParams(pr: any): string {
  const panels = pr?.engagementPanels;
  if (!Array.isArray(panels)) return '';
  for (const p of panels) {
    const params = p?.engagementPanelSectionListRenderer?.content
      ?.continuationItemRenderer?.continuationEndpoint?.getTranscriptEndpoint?.params;
    if (typeof params === 'string' && params) return params;
  }
  return '';
}

export function parseGetTranscript(j: any): TranscriptSegment[] {
  const groups = j?.actions?.[0]?.updateEngagementPanelAction?.content
    ?.transcriptRenderer?.body?.transcriptBodyRenderer?.cueGroups;
  if (!Array.isArray(groups)) return [];
  const out: TranscriptSegment[] = [];
  for (const g of groups) {
    const cues = g?.transcriptCueGroupRenderer?.cues;
    if (!Array.isArray(cues)) continue;
    for (const c of cues) {
      const r = c?.transcriptCueRenderer;
      const raw = r?.cue?.simpleText
        ?? (Array.isArray(r?.cue?.runs) ? r.cue.runs.map((x: any) => x?.text ?? '').join('') : '');
      const text = String(raw).replace(/\s+/g, ' ').trim();
      if (text) {
        out.push({
          start: (Number(r?.startMs) || 0) / 1000,
          duration: Math.max(0, Number(r?.durationMs) || 0) / 1000,
          text,
        });
      }
    }
  }
  return out;
}

export async function fetchYouTubeTranscript(
  videoId: string, title: string, tracks: CaptionTrack[], prefLang?: string,
  fetcher: typeof fetch = fetch, pickedTrack?: CaptionTrack,
): Promise<TranscriptResult> {
  // pickedTrack：面板用户显式选轨优先于语言偏好自动选择
  const track = pickedTrack ?? pickTrack(tracks, prefLang);
  if (!track) throw new VideoSummaryError('NO_CAPTIONS', '该视频没有可用字幕');
  const res = await fetcher(json3Url(track.baseUrl));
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
