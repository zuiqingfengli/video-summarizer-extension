import type { TranscriptSegment } from './types';
import {
  type CaptionTrack, getCaptionTracks, pickTrack,
  parseJson3, json3Url, getTranscriptParams, parseGetTranscript, parseTimedXml,
} from './extractors/youtube';
import type { ProbeName } from './page-probe';
import { DEFAULT_YT_CLIENTS, orderClients, type YtClient } from './platform-config';

// 字幕命中层级——平台漂移监测用：tt/gt/pot/pot-captured 为页面内四路，droid/ios/mweb 为客户端轮换
export type YoutubeRoute = 'tt' | 'gt' | 'pot' | 'pot-captured' | 'droid' | 'ios' | 'mweb' | 'none';

// YouTube 字幕四级级联（从 content.ts 抽出以可单测）：
// ① timedtext 同源直抓  ② Innertube get_transcript
// ③ 借播放器自身字幕请求（pot 响应体/pot URL）  ④ ANDROID/IOS/MWEB 客户端轮换
// 所有 DOM/页面能力经 deps 注入，失败细节汇总进 capFetchError 便于真机定位
export interface YoutubeCascadeDeps {
  fetch: typeof fetch;
  pageHtml?: string;                      // 可选：调用方若已有页面 HTML 可直接给（找不到再网络抓）
  fetchPageHtml: () => Promise<string>;   // fetch(location.href).text()，懒加载
  probeValue: (name: ProbeName) => Promise<any>;
  timedtextUrls: () => string[];          // 资源计时里的 timedtext URL
  // 借播放器字幕：先查已截获响应体；没有则触发播放器切轨加载并等待，
  // 返回 {body} 或 {url}（body 优先——零额外请求，url 重抓可能 429）
  borrowPlayerCaptions: () => Promise<{ body?: string; url?: string }>;
  buildTag: string;
  // 客户端轮换清单与「上次可用客户端」——由调用方从 storage 载入（可远程覆盖 + 自愈优先）
  clients?: YtClient[];
  lastGoodTag?: string | null;
  // 可选：① timedtext 与 ② get_transcript 并行（两者都是页面内独立便宜请求）。
  // 开启后任一慢/空都不拖累另一路，缩短首屏；代价是两路都可用时会多发一个 gt 请求。
  parallelFirstStages?: boolean;
}

export interface YoutubeCascadeResult {
  segments: TranscriptSegment[];
  track: CaptionTrack | null;
  capFetchError: string;
  route: YoutubeRoute;
}

export async function fetchYoutubeCaptions(
  videoId: string, pr: any, lang: string | undefined, deps: YoutubeCascadeDeps,
  pickedTrack?: CaptionTrack,
): Promise<YoutubeCascadeResult> {
  const { fetch: doFetch, probeValue, timedtextUrls, borrowPlayerCaptions, buildTag } = deps;
  const tracks = getCaptionTracks(pr);
  let segments: TranscriptSegment[] = [];
  let capFetchError = buildTag;
  let route: YoutubeRoute = 'none';
  // pickedTrack：面板用户显式选轨优先于语言偏好自动选择
  let track = pickedTrack ?? pickTrack(tracks, lang);
  const prefCode = pickedTrack?.languageCode ?? lang;

  const tryJson3 = async (baseUrl: string | undefined, tag: string) => {
    if (!baseUrl) return;
    try {
      // fmt=json3 必须覆写而非追加：baseUrl 自带 fmt=srv3 时重复参数被忽略会返回 XML
      const res = await doFetch(json3Url(baseUrl));
      const text = res.ok ? await res.text() : '';
      if (!res.ok) { capFetchError += ` | ${tag}:HTTP${res.status}`; return; }
      if (!text) { capFetchError += ` | ${tag}:empty`; return; }
      try { segments = parseJson3(JSON.parse(text)); if (segments.length) route = tag as YoutubeRoute; }
      catch { capFetchError += ` | ${tag}:not-json ${text.slice(0, 60)}`; }
    } catch (e: any) { capFetchError += ` | ${tag}:${String(e?.message ?? e).slice(0, 60)}`; }
  };

  // INNERTUBE_API_KEY/CLIENT_VERSION 取值顺序：①页面世界探针（window.ytcfg，零序列化最便宜）
  // → ②调用方已给的 DOM HTML（如有）→ ③最后才网络抓整页。这样常态下无需序列化整页 DOM。
  const cfgRe = (name: string, html: string) =>
    html.match(new RegExp(`"${name}":"([^"]+)"`))?.[1];
  let cfgSrc = '';
  let apiKey: string | undefined = (await probeValue('ytcfgApiKey')) ?? undefined;
  let clientVer: string | undefined = (await probeValue('ytcfgClientVersion')) ?? undefined;
  if (apiKey) cfgSrc = 'probe';
  if (!apiKey && deps.pageHtml) {
    apiKey = cfgRe('INNERTUBE_API_KEY', deps.pageHtml);
    clientVer ||= cfgRe('INNERTUBE_CLIENT_VERSION', deps.pageHtml);
    if (apiKey) cfgSrc = 'dom';
  }
  if (!apiKey) {
    const html = await deps.fetchPageHtml();
    apiKey = cfgRe('INNERTUBE_API_KEY', html);
    clientVer ||= cfgRe('INNERTUBE_CLIENT_VERSION', html);
    cfgSrc = apiKey ? 'fetch' : 'none';
  }

  const EMPTY = { seg: [] as TranscriptSegment[], err: '' };
  // 单条 timedtext/po t 抓取并解析；不修改共享状态，便于并行编排
  const parseTt = async (baseUrl: string | undefined, tag: string): Promise<{ seg: TranscriptSegment[]; err: string }> => {
    if (!baseUrl) return EMPTY;
    try {
      const res = await doFetch(json3Url(baseUrl));
      const text = res.ok ? await res.text() : '';
      if (!res.ok) return { seg: [], err: ` | ${tag}:HTTP${res.status}` };
      if (!text) return { seg: [], err: ` | ${tag}:empty` };
      try {
        const seg = parseJson3(JSON.parse(text));
        return { seg, err: seg.length ? '' : ` | ${tag}:not-json ${text.slice(0, 60)}` };
      } catch { return { seg: [], err: ` | ${tag}:not-json ${text.slice(0, 60)}` }; }
    } catch (e: any) { return { seg: [], err: ` | ${tag}:${String(e?.message ?? e).slice(0, 60)}` }; }
  };
  const gtParams = getTranscriptParams(pr);
  const captureGt = async (): Promise<{ seg: TranscriptSegment[]; err: string }> => {
    try {
      const j = await doFetch(`https://www.youtube.com/youtubei/v1/get_transcript?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: { client: { clientName: 'WEB', clientVersion: clientVer, hl: 'en' } },
          params: gtParams,
        }),
      }).then(r => (r.ok ? r.json() : null)).catch(() => null);
      if (!j) return EMPTY; // 请求失败不追加诊断（与原行为一致）
      const seg = parseGetTranscript(j);
      return { seg, err: seg.length ? '' : ' | gt:empty' };
    } catch { return EMPTY; }
  };

  if (deps.parallelFirstStages) {
    // ①+② 并行：两路都可用时同时发起，tt 结果优先
    const ttJob = track ? parseTt(track.baseUrl, 'tt') : Promise.resolve(EMPTY);
    const gtJob = gtParams && apiKey ? captureGt() : Promise.resolve({ seg: [] as TranscriptSegment[], err: ` | gt:no-params/key:${cfgSrc}` });
    const [ttRes, gtRes] = await Promise.all([ttJob, gtJob]);
    capFetchError += ttRes.err + gtRes.err;
    if (ttRes.seg.length) { segments = ttRes.seg; route = 'tt'; }
    else if (gtRes.seg.length) { segments = gtRes.seg; route = 'gt'; }
  } else {
    // ① timedtext（顺序）
    if (track) { const r = await parseTt(track.baseUrl, 'tt'); capFetchError += r.err; if (r.seg.length) { segments = r.seg; route = 'tt'; } }
    // ② Innertube get_transcript（"显示文字稿"面板 API，params 在 engagementPanels）
    if (!segments.length) {
      if (gtParams && apiKey) {
        const g = await captureGt();
        capFetchError += g.err; segments = g.seg;
        if (segments.length) route = 'gt';
      } else {
        capFetchError += ` | gt:no-params/key:${cfgSrc}`;
      }
    }
  }

  // ③ 借播放器字幕：响应体优先，pot URL 重抓兜底
  if (!segments.length) {
    const cap = await borrowPlayerCaptions();
    if (cap?.body) {
      const b = cap.body.trimStart();
      try {
        segments = b.startsWith('<') ? parseTimedXml(b) : parseJson3(JSON.parse(b));
      } catch {}
      if (segments.length) route = 'pot-captured';
      else capFetchError += ' | pot:captured-unparsed';
    } else {
      const potUrl = cap?.url
        ?? timedtextUrls().filter(u => u.includes('pot=')).pop()
        ?? timedtextUrls().pop();
      if (potUrl) await tryJson3(potUrl, 'pot');
      else capFetchError += ' | pot:no-url';
    }
  }

  // ④ Innertube 客户端轮换（X-YouTube-Client-Name 用数字 id）
  if (!segments.length && apiKey) {
    for (const c of orderClients(deps.clients ?? DEFAULT_YT_CLIENTS, deps.lastGoodTag)) {
      const apr = await doFetch(`https://www.youtube.com/youtubei/v1/player?key=${apiKey}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-YouTube-Client-Name': c.id,
          'X-YouTube-Client-Version': c.ver,
        },
        body: JSON.stringify({
          context: { client: { clientName: c.name, clientVersion: c.ver, hl: 'en', ...c.extra } },
          videoId,
        }),
      }).then(r => (r.ok ? r.json() : null)).catch(() => null);
      if (!apr) { capFetchError += ` | ${c.tag}:req-fail`; continue; }
      const atrack = pickTrack(getCaptionTracks(apr), prefCode);
      if (!atrack) {
        capFetchError += ` | ${c.tag}:${apr.playabilityStatus?.status ?? 'ok'}-no-caps`;
        continue;
      }
      await tryJson3(atrack.baseUrl, c.tag);
      if (segments.length) { track = atrack; break; }
    }
  }

  return { segments, track, capFetchError, route };
}
