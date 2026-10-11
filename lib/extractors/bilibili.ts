import { type TranscriptResult, type TranscriptSegment, VideoSummaryError } from '../types';
import { fetchWbiConclusion, fetchWbiPlayerData } from './bilibili-wbi';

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

export interface BilibiliPage {
  cid: number; p: number; pageCount: number;
  partTitle?: string;   // pages[].part：分P自己的标题
  videoTitle?: string;  // data.title：整稿标题
  upMid?: number;       // data.owner.mid：conclusion 接口要用
}

const normTitle = (s?: string) =>
  String(s ?? '').replace(/_哔哩哔哩.*$/i, '').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

// view API 按 bvid 短期缓存 + 在飞去重：一次操作链（canonicalize → 字幕/ASR 内部
// resolve）会连打 2-3 次 view，面板各 handler 入口又各打一次——高频调用会触发
// B站风控（-352）。缓存 promise 本体使并发调用共享同一次请求；
// WeakMap<fetcher> 隔离与 mixinKeyCache 同模式——测试 fake fetcher 互不污染。
const VIEW_TTL_MS = 5 * 60_000;
const viewCache = new WeakMap<typeof fetch, Map<string, { at: number; data: Promise<any> }>>();

function fetchViewData(bvid: string, fetcher: typeof fetch): Promise<any> {
  let m = viewCache.get(fetcher);
  if (!m) { m = new Map(); viewCache.set(fetcher, m); }
  const hit = m.get(bvid);
  if (hit && Date.now() - hit.at < VIEW_TTL_MS) return hit.data;
  const data = (async () => {
    const res = await fetcher(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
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
    return j?.data;
  })();
  m.set(bvid, { at: Date.now(), data });
  // 失败结果不留缓存——下次调用重试；引用比较避免误删并发写入的更新条目
  data.catch(() => { if (m.get(bvid)?.data === data) m.delete(bvid); });
  return data;
}

// 页面侧拿不到 cid 时（__INITIAL_STATE__ 提取失败/脏数据）按 bvid 从 view API 解析。
// p 为分 P 序号（1 起），缺省取第一 P。expectedTitle（页面标题）用于多 P 校验：
// p 取错时 pages[p-1].part 与标题对不上——按"标题↔分P名互含"重新定位正确分 P
export async function resolveBilibiliPage(
  bvid: string, p = 1, fetcher: typeof fetch = fetch, expectedTitle?: string,
): Promise<BilibiliPage> {
  const data = await fetchViewData(bvid, fetcher);
  const pages: any[] = Array.isArray(data?.pages) ? data.pages : [];
  if (!pages.length) throw new VideoSummaryError('FETCH_FAILED', '无法解析分 P cid');
  // p 越界（脏数据）回落第一 P，而不是钳到最后一 P——错分P比保守默认更糟
  let pick = p >= 1 && p <= pages.length ? Math.floor(p) - 1 : 0;
  const t = normTitle(expectedTitle);
  if (pages.length > 1 && t) {
    // 互含匹配要求分P名 ≥4 字符：短名（"8日"/"预告"/"P2"）会误中页面标题里的
    // 同名片段——"…8日真实观察"会被名为"8日"的分P劫持，解析出错分P的 cid
    const matchable = (pt: string) => pt.length >= 4 && (t.includes(pt) || pt.includes(t));
    const part = normTitle(pages[pick]?.part);
    if (!part || !matchable(part)) {
      const mi = pages.findIndex(pg => matchable(normTitle(pg?.part)));
      if (mi >= 0) pick = mi;
      else console.warn(`[vs-bili] 分P标题校验失败：P${pick + 1}「${pages[pick]?.part ?? ''}」与页面标题不符且无匹配，沿用`);
    }
  }
  const pg = pages[pick];
  if (!pg?.cid) throw new VideoSummaryError('FETCH_FAILED', '无法解析分 P cid');
  return {
    cid: Number(pg.cid), p: pick + 1, pageCount: pages.length,
    partTitle: typeof pg?.part === 'string' ? pg.part : undefined,
    videoTitle: typeof data?.title === 'string' ? data.title : undefined,
    upMid: Number(data?.owner?.mid) || undefined,
  };
}

export async function resolveBilibiliCid(
  bvid: string, p = 1, fetcher: typeof fetch = fetch,
): Promise<number> {
  return (await resolveBilibiliPage(bvid, p, fetcher)).cid;
}

async function fetchPlayerV2Data(bvid: string, cid: number, fetcher: typeof fetch): Promise<any> {
  const res = await fetcher(
    `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`,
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

// conclusion model_result.subtitle[] 对多P整稿是分P条目数组：按 cid 精确匹配 →
// 分P名匹配 → 分P序数定位当前分P；全落空返回 null（宁可 NO_CAPTIONS 走 ASR，
// 也不能像固定 [0] 那样把 P1 字幕用到任意分P——整稿标题一致，错得毫无痕迹）
function pickConclusionPart(subList: any[], cid: number, pages: any[] | undefined, p: number): any {
  if (!subList.length) return null;
  if (subList.length === 1) return subList[0];
  const byCid = subList.find(s => Number(s?.cid) === cid);
  if (byCid) return byCid;
  const partTitle = normTitle(pages?.[p - 1]?.part);
  if (partTitle) {
    const byPart = subList.find(s => {
      const t = normTitle(s?.part ?? s?.title);
      return t === partTitle || (t.length >= 4 && partTitle.length >= 4 && (t.includes(partTitle) || partTitle.includes(t)));
    });
    if (byPart) return byPart;
  }
  // 序数兜底仅在数组与分P一一对应时安全：合集里单P视频（p=1）拿到的数组可能
  // 是整个合辑的分集列表，盲取 [0] 就是第一集的字幕——宁落 NO_CAPTIONS 走 ASR
  return pages?.length === subList.length ? (subList[p - 1] ?? null) : null;
}

// 轨选择：字幕轨列表里可能混错轨（换源后 B站残留的错视频 AI 轨等），
// subtitles[0] 抽签式取轨是"内容对不上"的来源——用户显式选轨优先，否则 [0]
const pickSub = (subs: any[], lan?: string) =>
  (lan ? subs.find(s => s?.lan === lan) : undefined) ?? subs[0];

// 标题锚点校验：B站侧偶发把"别的视频"的字幕轨挂进列表（换源残留/AI轨配错），
// 实测同 cid 三种轨三种内容且抽签命中——功能字过滤后取标题 3-gram 探针，
// 正文一个都不命中 = 轨内容疑似不属于本视频。
// 只用于"换轨/告警"决策不阻断使用：标题党/无口播视频会误中，误中代价仅一个标记
const STOP_CHARS = /[的地得了是在我你他她它们和就都不也很到说要去会着这那每各些个么什怎谁哪几多大小好坏新旧让被把向从于以为且并之其乃则然如若虽因所甚更最但却可能应该这那]/;
const STOP_WORDS = /为什么|什么|怎么|如何|没有|还是|就是|可以|知道|关于|如果|因为|所以|但是|只是|真的|竟然|居然|到底|这样|那样|现在|之前|以后|时候|原因|方法|应该|可能|已经|虽然|甚至|一下|一些|一直|不能|不会|不要|不用|不是|这种|那种|一个|我们|你们|他们|她们|大家|今天|昨天|明天|感觉|东西|问题|意思|时候/;
function subsLooksOff(title: string | undefined, segText: string): boolean {
  const norm = String(title ?? '').replace(/[^\p{L}\p{N}]+/gu, '');
  if (norm.length < 4 || !segText) return false;
  const probes = new Set<string>();
  for (let i = 0; i + 3 <= norm.length; i++) {
    const w = norm.slice(i, i + 3);
    if (!STOP_CHARS.test(w) && !STOP_WORDS.test(w)) probes.add(w);
  }
  if (!probes.size) return false;
  for (const p of probes) if (segText.includes(p)) return false;
  return true;
}

interface SubPick { sub: any; segments: TranscriptSegment[]; suspicious: boolean }

// 候选轨遍历：显式选轨优先，其后按原序补位（上限 4 条防雪崩式请求）。
// 内容与标题零命中的轨判可疑跳过；全部可疑仍返回首个可用并打 suspicious 标记
async function fetchTrackFrom(
  list: any[], lan: string | undefined, title: string | undefined, fetcher: typeof fetch,
): Promise<SubPick | null> {
  const first = pickSub(list, lan);
  const order = [first, ...list.filter(s => s && s !== first)].filter(Boolean).slice(0, 4);
  let fallback: SubPick | null = null;
  let lastErr: VideoSummaryError | null = null;
  for (const sub of order) {
    const url = String(sub?.subtitle_url ?? '');
    if (!url) continue;
    const res = await fetcher(normalizeSubUrl(url), { credentials: 'include' });
    if (!res.ok) {
      lastErr = new VideoSummaryError('FETCH_FAILED', `字幕请求失败 ${res.status}`);
      continue;
    }
    let segments: TranscriptSegment[] = [];
    try {
      segments = parseBilibiliSubtitle(await res.json());
    } catch {
      lastErr = new VideoSummaryError('FETCH_FAILED', '字幕响应解析失败');
      continue;
    }
    if (!segments.length) continue;
    if (!subsLooksOff(title, segments.map(s => s.text).join(''))) {
      return { sub, segments, suspicious: false };
    }
    fallback ||= { sub, segments, suspicious: true };
  }
  // 全部轨都拉不下来 → 沿用旧语义抛 FETCH_FAILED（不进 NO_CAPTIONS/ASR 兜底）
  if (!fallback && lastErr) throw lastErr;
  return fallback;
}

export async function fetchBilibiliTranscript(
  bvid: string, cid: number, fetcher: typeof fetch = fetch, p = 1, pickedLan?: string,
  expectedTitle?: string,
): Promise<TranscriptResult> {
  // 归属校验：响应必须同时匹配请求的 bvid 与 cid——多P视频所有分P共享同一 bvid，
  // 只验 bvid 拦不住"错分P数据"：player/v2 按 cid 取数，cid 属于别的分P/视频时
  // 照样返回 data.bvid===本视频的合法数据，字幕整个是错的
  const wrongOwner = (d: any) =>
    (d?.bvid && String(d.bvid) !== bvid) || (d?.cid && Number(d.cid) !== cid);
  let data: any = await fetchPlayerV2Data(bvid, cid, fetcher);
  if (wrongOwner(data)) {
    cid = await resolveBilibiliCid(bvid, p, fetcher);
    data = await fetchPlayerV2Data(bvid, cid, fetcher);
    if (wrongOwner(data)) {
      throw new VideoSummaryError('FETCH_FAILED', '分P数据异常，请刷新页面重试');
    }
  }
  // 标题锚点：data.title 常为空（v2 不返标题字段），用页面标题兜底——错轨检测的锚。
  // 注意必须用 || 而非 ??：v2 若返回 title:''（空串非 undefined），?? 不兜底 → 锚点恒空 → 校验失效
  const anchorTitle = String(data?.title || expectedTitle || '');
  let via = 'v2';
  let picked = await fetchTrackFrom(
    Array.isArray(data?.subtitle?.subtitles) ? data.subtitle.subtitles : [],
    pickedLan, anchorTitle, fetcher);
  // v2 无轨或全可疑 → wbi 兜底：错轨在 wbi 侧常是不同的轨/版本，值得再碰一轮。
  // WBI 响应同样要做归属校验——签名参数按 cid 取数，错 cid 返回错视频数据
  if (!picked || picked.suspicious) {
    const wbiData = await fetchWbiPlayerData(bvid, cid, fetcher);
    if (wbiData && wrongOwner(wbiData)) {
      throw new VideoSummaryError('FETCH_FAILED', '分P数据异常，请刷新页面重试');
    }
    const wbiSubs: any[] = Array.isArray(wbiData?.subtitle?.subtitles) ? wbiData.subtitle.subtitles : [];
    const wbiPicked = await fetchTrackFrom(wbiSubs, pickedLan, anchorTitle, fetcher);
    if (wbiPicked && (!wbiPicked.suspicious || !picked)) {
      picked = wbiPicked;
      data = wbiData;
      via = 'wbi';
    }
  }
  if (!picked || picked.suspicious) {
    // 官方 AI 产物兜底：conclusion 接口可能带 B站官方 ASR 字幕（subtitle[].part_subtitle
    // 含逐段时间戳）。用户轨全可疑时仍值得碰——与轨列表是不同资产。
    // up_mid 从 view API 取（已缓存，canonicalize 时查过同一 bvid）
    const view = await fetchViewData(bvid, fetcher).catch(() => null);
    const upMid = Number(view?.owner?.mid) || undefined;
    const concl = await fetchWbiConclusion(bvid, cid, upMid, fetcher);
    const subList: any[] = Array.isArray(concl?.subtitle) ? concl.subtitle : [];
    // 多P整稿的 subtitle[] 按分P组织——固定 [0] 会把 P1 字幕用到任意分P：
    // data.title 是整稿标题（跨分P一致），面板标题仍对但内容整段串到 P1。
    // 按 cid → 分P名 → 分P序数定位当前条目；定位不到宁可 NO_CAPTIONS 走 ASR
    const aiEntry = pickConclusionPart(subList, cid, view?.pages, p);
    const aiParts: any[] = Array.isArray(aiEntry?.part_subtitle) ? aiEntry.part_subtitle : [];
    const aiSegments = aiParts
      .map((s: any) => ({
        start: Number(s?.start_timestamp) || 0,
        duration: Math.max(0, (Number(s?.end_timestamp) || 0) - (Number(s?.start_timestamp) || 0)),
        text: String(s?.content ?? '').trim(),
      }))
      .filter((s: TranscriptSegment) => s.text);
    if (aiSegments.length) {
      const conclOff = subsLooksOff(anchorTitle, aiSegments.map(s => s.text).join(''));
      // concl 干净 → 用它自救；concl 也可疑且手里没有可疑用户轨 → 仍返回但打标记
      if (!conclOff || !picked) {
        return {
          videoId: bvid, title: data?.title ?? '',
          trackKind: 'auto', language: 'zh', segments: aiSegments, resolvedCid: cid,
          via: 'concl', suspicious: conclOff || undefined,
        };
      }
    }
    if (!picked) throw new VideoSummaryError('NO_CAPTIONS', '该视频暂无字幕，暂不支持');
  }
  if (!picked) throw new VideoSummaryError('NO_CAPTIONS', '该视频暂无字幕，暂不支持');
  return {
    videoId: bvid,
    title: data?.title ?? '',
    trackKind: String(picked.sub?.lan ?? '').startsWith('ai-') ? 'auto' : 'uploaded',
    language: picked.sub?.lan,
    via,
    suspicious: picked.suspicious || undefined,
    segments: picked.segments,
    resolvedCid: cid, // 可能是 bvid 校验后重新解析的值——下游必须用此 cid 而非入参
  };
}
