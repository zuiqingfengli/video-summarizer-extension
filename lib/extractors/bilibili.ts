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

// 页面侧拿不到 cid 时（__INITIAL_STATE__ 提取失败/脏数据）按 bvid 从 view API 解析。
// p 为分 P 序号（1 起），缺省取第一 P。
export async function resolveBilibiliCid(
  bvid: string, p = 1, fetcher: typeof fetch = fetch,
): Promise<number> {
  const res = await fetcher(
    `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`,
    { credentials: 'include' },
  );
  if (!res.ok) throw new VideoSummaryError('FETCH_FAILED', `view ${res.status}`);
  let j: any;
  try {
    j = await res.json();
  } catch {
    throw new VideoSummaryError('FETCH_FAILED', 'view 响应解析失败');
  }
  if (j?.code !== 0) throw new VideoSummaryError('FETCH_FAILED', `view code=${j?.code}`);
  const pages: any[] = Array.isArray(j?.data?.pages) ? j.data.pages : [];
  const cid = pages[p - 1]?.cid ?? pages[0]?.cid;
  if (!cid) throw new VideoSummaryError('FETCH_FAILED', '无法解析分 P cid');
  return Number(cid);
}

async function fetchPlayerV2Data(bvid: string, cid: number, fetcher: typeof fetch): Promise<any> {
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
  return j?.data;
}

export async function fetchBilibiliTranscript(
  bvid: string, cid: number, fetcher: typeof fetch = fetch, p = 1,
): Promise<TranscriptResult> {
  // 归属校验：传入的 cid 若属于别的视频（脏页面状态/分P错配），player/v2 可能按 cid
  // 返回那个视频的数据——用响应携带的 bvid 校验，不一致按 view API 权威解析重试一次
  let data: any = await fetchPlayerV2Data(bvid, cid, fetcher);
  if (data?.bvid && data.bvid !== bvid) {
    cid = await resolveBilibiliCid(bvid, p, fetcher);
    data = await fetchPlayerV2Data(bvid, cid, fetcher);
    if (data?.bvid && data.bvid !== bvid) {
      throw new VideoSummaryError('FETCH_FAILED', '分P数据异常，请刷新页面重试');
    }
  }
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
    resolvedCid: cid, // 可能是 bvid 校验后重新解析的值——下游必须用此 cid 而非入参
  };
}
