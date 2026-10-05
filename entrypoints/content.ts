import { defineContentScript } from 'wxt/sandbox';
import { browser } from 'wxt/browser';
import { probePage } from '../lib/page-probe';
import { extractBvid } from '../lib/extractors/bilibili';
import { extractJsonObject, getCaptionTracks } from '../lib/extractors/youtube';
import { fetchYoutubeCaptions } from '../lib/youtube-cascade';
import { SummaryPanel } from '../lib/panel/panel';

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

    // 轻量轨列表探针：只取轨道不抓字幕，供面板下拉选择（B站轨在 SW 侧解析，不列）
    const getTracks = async () => {
      if (!isYoutube) return [];
      const pr = await probePage<any>(
        'document.querySelector("#movie_player")?.getPlayerResponse?.() ?? window.ytInitialPlayerResponse'
      );
      return getCaptionTracks(pr);
    };

    // payload 在 summarize 时惰性收集：SPA 切换视频后 tracks/cid 取当前页最新值
    const getPayload = async (pickedTrack?: import('../lib/extractors/youtube').CaptionTrack) => {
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
        // 字幕级联细节全在 lib/youtube-cascade.ts（可单测）；这里只提供页面侧能力：
        // capturedCaps 截获缓冲 → postMessage 触发播放器切轨 → 轮询等待 → 恢复轨道
        const vcap = () => capturedCaps.filter(c => c.url.includes(`v=${videoId}`)).pop();
        const timedtextUrls = () =>
          (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
            .map(e => e.name)
            .filter(u => u.includes('timedtext') && u.includes(`v=${videoId}`));
        const borrowPlayerCaptions = async () => {
          const cap = vcap();
          if (cap) return { body: cap.body };
          window.postMessage({ __vsCapCmd: 'trigger', lang }, location.origin);
          const deadline = Date.now() + 4000;
          let potUrl: string | undefined;
          let got: { url: string; body: string } | undefined;
          try {
            while (!got && Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 300));
              got = vcap();
              potUrl ||= timedtextUrls().pop();
            }
          } finally {
            window.postMessage({ __vsCapCmd: 'restore' }, location.origin);
          }
          return got ? { body: got.body } : { url: potUrl };
        };
        const { segments, track, capFetchError } = await fetchYoutubeCaptions(videoId, pr, lang, {
          fetch,
          pageHtml: document.documentElement.innerHTML,
          fetchPageHtml: async () =>
            htmlCache ||= await fetch(location.href).then(r => r.text()).catch(() => ''),
          probeValue: expr => probePage(expr),
          timedtextUrls,
          borrowPlayerCaptions,
          buildTag: `b${__BUILD_TS__}`,
        }, pickedTrack);
        return {
          source: 'youtube', videoId, title, tracks, segments, capFetchError, pickedTrack,
          trackKind: track?.kind === 'asr' ? 'auto' : 'uploaded',
          language: track?.languageCode,
        };
      }
      // bilibili：__INITIAL_STATE__.videoData.pages[p-1].cid 是多 P 视频的正确 cid
      const videoId = extractBvid(location.href) ?? '';
      const urlP = Number(new URLSearchParams(location.search).get('p') ?? '1');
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
      // 分P序号默认取 URL ?p。仅当确认是多P视频（pages>1）才信 DOM 分P高亮——
      // 合集列表的 .video-pod 高亮是"合集序号"而非本分P号，错选会拿错分P字幕；
      // 且必须落在 pages 范围内，越界（如合集序号）退回 URL 值
      let p = urlP;
      if (pages.length > 1) {
        const domP = Number(await probePage<any>(
          `(()=>{const cur=document.querySelector('#multi_page .cur-page,#multi_page li.on,#multi_page li.cur');
          if(!cur)return 0;const list=Array.from(document.querySelectorAll('#multi_page li'));
          const i=list.indexOf(cur);return i>=0?i+1:0})()`
        ));
        if (domP >= 1 && domP <= pages.length) p = domP;
      }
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
      panel = videoId ? new SummaryPanel(getPayload, getTracks) : null;
    };

    // Alt+S 快捷键（SW commands.onCommand 转发）；非视频页 panel 为 null 无操作
    // PROGRESS：总结进度/流式增量，转发面板更新骨架屏与实时输出
    browser.runtime.onMessage.addListener((msg: any) => {
      if (msg?.type === 'TOGGLE_PANEL') panel?.toggle();
      else if (msg?.type === 'PROGRESS') panel?.onProgress(msg);
    });

    // SPA 导航：YouTube 有 yt-navigate-finish；B站无可靠事件，用轮询兜底
    window.addEventListener('yt-navigate-finish', check);
    if (!isYoutube) setInterval(check, 1500);
    check();
  },
});
