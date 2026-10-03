import { defineContentScript } from 'wxt/sandbox';
import { probePage } from '../lib/page-probe';
import { extractBvid } from '../lib/extractors/bilibili';
import { extractJsonObject, getCaptionTracks } from '../lib/extractors/youtube';
import { SummaryPanel } from '../lib/panel/panel';

export default defineContentScript({
  matches: ['*://*.youtube.com/watch*', '*://*.bilibili.com/video/*'],
  main() {
    let currentVideoId: string | null = null;
    let panel: SummaryPanel | null = null;

    const isYoutube = location.hostname.includes('youtube.com');

    // payload 在 summarize 时惰性收集：SPA 切换视频后 tracks/cid 取当前页最新值
    const getPayload = async () => {
      if (isYoutube) {
        const videoId = new URLSearchParams(location.search).get('v') ?? '';
        let pr = await probePage<any>(
          // getPlayerResponse 始终反映当前播放器实例（SPA 换视频后全局变量可能仍是旧视频的）
          'document.querySelector("#movie_player")?.getPlayerResponse?.() ?? window.ytInitialPlayerResponse'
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
