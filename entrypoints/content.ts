import { defineContentScript } from 'wxt/sandbox';
import { probePage } from '../lib/page-probe';
import { extractBvid } from '../lib/extractors/bilibili';
import { extractJsonObject, getCaptionTracks } from '../lib/extractors/youtube';
import { SummaryPanel } from '../lib/panel/panel';

export default defineContentScript({
  matches: ['*://*.youtube.com/watch*', '*://*.bilibili.com/video/*'],
  main() {
    let currentVideo = '';
    let panel: SummaryPanel | null = null;

    const isYoutube = location.hostname.includes('youtube.com');

    // payload 在 summarize 时惰性收集：SPA 切换视频后 tracks/cid 取当前页最新值
    const getPayload = async () => {
      if (isYoutube) {
        const videoId = new URLSearchParams(location.search).get('v') ?? '';
        let pr = await probePage<any>(
          'window.ytInitialPlayerResponse ?? document.querySelector("#movie_player")?.getPlayerResponse?.()'
        );
        if (!pr) {
          // CSP 拦截 inline script 时的兜底：抓当前页 HTML 解析内嵌 playerResponse
          const html = await fetch(location.href).then(r => r.text()).catch(() => '');
          pr = extractJsonObject(html, 'ytInitialPlayerResponse');
        }
        const tracks = getCaptionTracks(pr);
        const title = pr?.videoDetails?.title ?? document.title;
        return { source: 'youtube', videoId, title, tracks };
      }
      // bilibili：__INITIAL_STATE__.videoData.pages[p-1].cid 是多 P 视频的正确 cid
      const videoId = extractBvid(location.href) ?? '';
      let init = await probePage<any>('window.__INITIAL_STATE__');
      if (!init) {
        // 同上：probe 被 CSP 拦截时从页面 HTML 提取 __INITIAL_STATE__
        const html = await fetch(location.href).then(r => r.text()).catch(() => '');
        init = extractJsonObject(html, 'window.__INITIAL_STATE__');
      }
      const p = Number(new URLSearchParams(location.search).get('p') ?? '1');
      const pages: any[] = init?.videoData?.pages ?? [];
      const cid = pages[p - 1]?.cid ?? init?.videoData?.cid;
      return { source: 'bilibili', videoId, cid, title: init?.videoData?.title ?? document.title };
    };

    const check = () => {
      const key = location.href;
      if (key === currentVideo) return;
      currentVideo = key;
      const videoId = isYoutube
        ? new URLSearchParams(location.search).get('v')
        : extractBvid(location.href);
      if (videoId && !panel) {
        panel = new SummaryPanel(getPayload);
      } else if (!videoId && panel) {
        panel.destroy();
        panel = null;
      }
    };

    // SPA 导航：YouTube 有 yt-navigate-finish；B站用轮询兜底
    window.addEventListener('yt-navigate-finish', check);
    setInterval(check, 1500);
    check();
  },
});
