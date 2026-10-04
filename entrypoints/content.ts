import { defineContentScript } from 'wxt/sandbox';
import { browser } from 'wxt/browser';
import { probePage } from '../lib/page-probe';
import { extractBvid } from '../lib/extractors/bilibili';
import { extractJsonObject, getCaptionTracks, pickTrack, parseJson3, json3Url, getTranscriptParams, parseGetTranscript, parseTimedXml } from '../lib/extractors/youtube';
import { SummaryPanel } from '../lib/panel/panel';
import type { TranscriptSegment } from '../lib/types';

declare const __BUILD_TS__: string;

export default defineContentScript({
  matches: ['*://*.youtube.com/watch*', '*://*.bilibili.com/video/*'],
  main() {
    let currentVideoId: string | null = null;
    let panel: SummaryPanel | null = null;

    const isYoutube = location.hostname.includes('youtube.com');

    // MAIN world 钩子截获的播放器字幕响应（youtube-mainworld.ts postMessage 过来）——
    // 播放器请求自带 PO Token，直接用它的响应体，不发二次请求避免 429
    const capturedCaps: { url: string; body: string }[] = [];
    window.addEventListener('message', (e) => {
      const d = e.data;
      if (d?.__vsCap && typeof d.url === 'string' && typeof d.body === 'string') {
        capturedCaps.push({ url: d.url, body: d.body });
        if (capturedCaps.length > 4) capturedCaps.shift();
      }
    });

    // 字幕轨语言偏好与总结语言一致；读设置失败静默退化为默认轨
    const summaryLang = async (): Promise<string | undefined> => {
      try {
        const res = await browser.runtime.sendMessage({ type: 'GET_SETTINGS' }) as { settings?: { summaryLanguage?: string } } | undefined;
        return res?.settings?.summaryLanguage;
      } catch { return undefined; }
    };

    // payload 在 summarize 时惰性收集：SPA 切换视频后 tracks/cid 取当前页最新值
    const getPayload = async () => {
      if (isYoutube) {
        const videoId = new URLSearchParams(location.search).get('v') ?? '';
        let pr = await probePage<any>(
          // getPlayerResponse 始终反映当前播放器实例（SPA 换视频后全局变量可能仍是旧视频的）
          'document.querySelector("#movie_player")?.getPlayerResponse?.() ?? window.ytInitialPlayerResponse'
        );
        let htmlCache = '';
        // 双重保险：以 URL videoId 为准校验，旧播放器数据/错误响应一律丢弃重取
        if (pr?.videoDetails?.videoId !== videoId) {
          htmlCache = await fetch(location.href).then(r => r.text()).catch(() => '');
          const fresh = extractJsonObject(htmlCache, 'ytInitialPlayerResponse');
          pr = fresh?.videoDetails?.videoId === videoId ? fresh : null;
        }
        const tracks = getCaptionTracks(pr);
        const title = pr?.videoDetails?.title ?? document.title;
        const lang = await summaryLang();
        // 级联三路取字幕：① 页面同源 timedtext  ② Innertube get_transcript（"显示
        // 文字稿"面板 API） ③ ANDROID 客户端 player（不受 PO Token 限制，其
        // captionTracks 可裸抓）。任一成功即止，失败细节汇总进 capFetchError。
        let segments: TranscriptSegment[] = [];
        let capFetchError = `b${__BUILD_TS__}`;
        let track = pickTrack(tracks, lang);
        const tryJson3 = async (baseUrl: string | undefined, tag: string) => {
          if (!baseUrl) return;
          try {
            // fmt=json3 必须覆写而非追加：部分 baseUrl 自带 fmt=srv3，重复参数被忽略会返回 XML
            const res = await fetch(json3Url(baseUrl));
            const text = res.ok ? await res.text() : '';
            if (!res.ok) { capFetchError += ` | ${tag}:HTTP${res.status}`; return; }
            if (!text) { capFetchError += ` | ${tag}:empty`; return; }
            try { segments = parseJson3(JSON.parse(text)); }
            catch { capFetchError += ` | ${tag}:not-json ${text.slice(0, 60)}`; }
          } catch (e: any) { capFetchError += ` | ${tag}:${String(e?.message ?? e).slice(0, 60)}`; }
        };
        // INNERTUBE_API_KEY/CLIENT_VERSION 三源兜底：live DOM 内嵌 ytcfg.set script、
        // 抓取页 HTML（必要时补一次 fetch）、window.ytcfg probe（CSP 可能拦）。
        // 正则与 yt-dlp 的网页提取思路一致
        const cfgRe = (name: string, html: string) =>
          html.match(new RegExp(`"${name}":"([^"]+)"`))?.[1];
        let cfgSrc = '';
        const pageHtml = document.documentElement.innerHTML;
        let apiKey = cfgRe('INNERTUBE_API_KEY', pageHtml) ?? cfgRe('INNERTUBE_API_KEY', htmlCache);
        let clientVer = cfgRe('INNERTUBE_CLIENT_VERSION', pageHtml) ?? cfgRe('INNERTUBE_CLIENT_VERSION', htmlCache);
        if (!apiKey) {
          htmlCache ||= await fetch(location.href).then(r => r.text()).catch(() => '');
          apiKey = cfgRe('INNERTUBE_API_KEY', htmlCache);
          clientVer ||= cfgRe('INNERTUBE_CLIENT_VERSION', htmlCache);
          cfgSrc = 'fetch';
        } else cfgSrc = 'dom';
        apiKey ??= await probePage<string>("window.ytcfg?.get?.('INNERTUBE_API_KEY') ?? window.ytcfg?.data_?.INNERTUBE_API_KEY ?? null") ?? undefined;
        if (apiKey && cfgSrc === 'fetch') cfgSrc = 'probe';
        clientVer ??= await probePage<string>("window.ytcfg?.get?.('INNERTUBE_CLIENT_VERSION') ?? window.ytcfg?.data_?.INNERTUBE_CLIENT_VERSION ?? null") ?? undefined;
        if (!apiKey) cfgSrc = 'none';
        if (track) await tryJson3(track.baseUrl, 'tt');
        if (!segments.length) {
          const params = getTranscriptParams(pr);
          if (params && apiKey) {
            const j = await fetch(`https://www.youtube.com/youtubei/v1/get_transcript?key=${apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                context: { client: { clientName: 'WEB', clientVersion: clientVer, hl: 'en' } },
                params,
              }),
            }).then(r => (r.ok ? r.json() : null)).catch(() => null);
            if (j) segments = parseGetTranscript(j);
            if (!segments.length) capFetchError += ' | gt:empty';
          } else {
            capFetchError += ` | gt:no-params/key:${cfgSrc}`;
          }
        }
        // 借播放器自己的字幕请求：优先直接解析 MAIN world 钩子截获的响应体
        // （零额外请求）；截不到再退回资源计时里的 pot URL 重抓（可能 429）
        if (!segments.length) {
          const vcap = () => capturedCaps.filter(c => c.url.includes(`v=${videoId}`)).pop();
          const timedtextUrls = () =>
            (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
              .map(e => e.name)
              .filter(u => u.includes('timedtext') && u.includes(`v=${videoId}`));
          let cap = vcap();
          let potUrl: string | undefined;
          if (!cap) {
            // 仅在字幕明确关闭时借 CC 按钮触发一次字幕加载（'true' 或缺省都不碰，
            // 避免把用户已开的字幕关掉）；抓完恢复原状，finally 保证恢复点击必达
            const btn = document.querySelector<HTMLButtonElement>('.ytp-subtitles-button');
            const clicked = btn?.getAttribute('aria-pressed') === 'false';
            try {
              if (clicked) btn!.click();
              const deadline = Date.now() + 4000;
              while (!cap && Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 300));
                cap = vcap();
                potUrl ||= timedtextUrls().pop();
              }
            } finally {
              if (clicked && btn!.isConnected) btn!.click();
            }
          }
          if (cap) {
            const b = cap.body.trimStart();
            try {
              segments = b.startsWith('<') ? parseTimedXml(b) : parseJson3(JSON.parse(b));
            } catch {}
            if (!segments.length) capFetchError += ' | pot:captured-unparsed';
          } else {
            potUrl ||= timedtextUrls().filter(u => u.includes('pot=')).pop() ?? timedtextUrls().pop();
            if (potUrl) await tryJson3(potUrl, 'pot');
            else capFetchError += ' | pot:no-url';
          }
        }
        // 客户端轮换：YouTube 对各客户端分批要求 PO Token，某客户端被墙就换下一个
        // （yt-dlp 同款策略）。X-YouTube-Client-Name 用数字 client id
        if (!segments.length && apiKey) {
          const clients = [
            { tag: 'droid', name: 'ANDROID', ver: '20.10.38', id: '3', extra: { androidSdkVersion: 34 } },
            { tag: 'ios', name: 'IOS', ver: '20.10.4', id: '5', extra: { deviceModel: 'iPhone16,2' } },
            { tag: 'mweb', name: 'MWEB', ver: '2.20250311.03.00', id: '2', extra: {} },
          ];
          for (const c of clients) {
            const apr = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${apiKey}`, {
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
            const atracks = getCaptionTracks(apr);
            const atrack = pickTrack(atracks, lang);
            if (!atrack) {
              capFetchError += ` | ${c.tag}:${apr.playabilityStatus?.status ?? 'ok'}-no-caps`;
              continue;
            }
            await tryJson3(atrack.baseUrl, c.tag);
            if (segments.length) { track = atrack; break; }
          }
        }
        return {
          source: 'youtube', videoId, title, tracks, segments, capFetchError,
          trackKind: track?.kind === 'asr' ? 'auto' : 'uploaded',
          language: track?.languageCode,
        };
      }
      // bilibili：__INITIAL_STATE__.videoData.pages[p-1].cid 是多 P 视频的正确 cid
      const videoId = extractBvid(location.href) ?? '';
      const p = Number(new URLSearchParams(location.search).get('p') ?? '1');
      let init = await probePage<any>('window.__INITIAL_STATE__');
      // SPA 换视频后 __INITIAL_STATE__ 可能残留旧视频数据（B站路由不更新它）——
      // bvid 与 URL 对不上即脏数据，从服务端渲染的当前页 HTML 重新提取；
      // 仍不匹配则置空，cid 交给 SW 用 view API 兜底解析（避免拿错视频字幕）
      if (init?.videoData?.bvid !== videoId) {
        const html = await fetch(location.href).then(r => r.text()).catch(() => '');
        const fresh = extractJsonObject(html, 'window.__INITIAL_STATE__');
        init = fresh?.videoData?.bvid === videoId ? fresh : null;
      }
      const pages: any[] = init?.videoData?.pages ?? [];
      const cid = pages[p - 1]?.cid ?? init?.videoData?.cid;
      return { source: 'bilibili', videoId, cid, p, title: init?.videoData?.title ?? document.title };
    };

    const check = () => {
      const videoId = isYoutube
        ? new URLSearchParams(location.search).get('v')
        : extractBvid(location.href);
      // videoId 未变（含仅参数变化）不重建；换视频/离开视频页销毁旧面板，
      // panel.destroyed 会阻断在飞请求把旧视频结果写进新面板
      if (videoId === currentVideoId) return;
      currentVideoId = videoId;
      panel?.destroy();
      panel = videoId ? new SummaryPanel(getPayload) : null;
    };

    // SPA 导航：YouTube 有 yt-navigate-finish；B站无可靠事件，用轮询兜底
    window.addEventListener('yt-navigate-finish', check);
    if (!isYoutube) setInterval(check, 1500);
    check();
  },
});
