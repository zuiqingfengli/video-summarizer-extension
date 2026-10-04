import { TranscriptResult, TranscriptSegment, VideoSummaryError } from '../types';
import { fetchWbiPlayerData } from './bilibili-wbi';

export function extractBvid(url: string): string | null {
  return url.match(/bilibili\.com\/video\/(BV[\w]+)/)?.[1] ?? null;
}

export function parseBilibiliSubtitle(j: any): TranscriptSegment[] {
  const body = Array.isArray(j?.body) ? j.body : [];
  return body
    .map((b: any) => ({
      start: Number(b?.from) || 0,
      duration: Math.max(0, (Number(b?.to) || 0) - (Number(b?.from) || 0)),
      text: String(b?.content ?? '').trim(),
    }))
    .filter((s: TranscriptSegment) => s.text);
}

export function normalizeSubUrl(u: string): string {
  return u.startsWith('//') ? `https:${u}` : u;
}

export async function fetchBilibiliTranscript(
  bvid: string, cid: number, fetcher: typeof fetch = fetch,
): Promise<TranscriptResult> {
  const res = await fetcher(
    `https://api.bilibili.com/x/player/v2?bvid=${bvid}&cid=${cid}`,
    { credentials: 'include' },
  );
  if (!res.ok) throw new VideoSummaryError('FETCH_FAILED', `player/v2 ${res.status}`);
  let j: any;
  try {
    j = await res.json();
  } catch {
    throw new VideoSummaryError('FETCH_FAILED', 'player/v2 响应解析失败');
  }
  if (j?.code === -101) throw new VideoSummaryError('NEED_LOGIN', '请登录 B 站后重试');
  if (j?.code !== 0) throw new VideoSummaryError('FETCH_FAILED', `player/v2 code=${j?.code}`);
  let data: any = j?.data;
  let subs: any[] = Array.isArray(data?.subtitle?.subtitles) ? data.subtitle.subtitles : [];
  let subUrl = String(subs[0]?.subtitle_url ?? '');
  if (!subs.length || !subUrl) {
    // 普通 v2 不返回字幕时，走 WBI 签名的 wbi/v2 兜底（AI 字幕常只在该接口返回）
    const wbiData = await fetchWbiPlayerData(bvid, cid, fetcher);
    const wbiSubs: any[] = Array.isArray(wbiData?.subtitle?.subtitles) ? wbiData.subtitle.subtitles : [];
    const wbiSubUrl = String(wbiSubs[0]?.subtitle_url ?? '');
    if (!wbiSubs.length || !wbiSubUrl) {
      throw new VideoSummaryError('NO_CAPTIONS', '该视频暂无字幕，暂不支持');
    }
    data = wbiData;
    subs = wbiSubs;
    subUrl = wbiSubUrl;
  }
  const subRes = await fetcher(normalizeSubUrl(subUrl), { credentials: 'include' });
  if (!subRes.ok) throw new VideoSummaryError('FETCH_FAILED', `字幕请求失败 ${subRes.status}`);
  let subJson: any;
  try {
    subJson = await subRes.json();
  } catch {
    throw new VideoSummaryError('FETCH_FAILED', '字幕响应解析失败');
  }
  const segments = parseBilibiliSubtitle(subJson);
  if (!segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
  return {
    videoId: bvid,
    title: data?.title ?? '',
    trackKind: String(subs[0].lan).startsWith('ai-') ? 'auto' : 'uploaded',
    language: subs[0].lan,
    segments,
  };
}
