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
        // 双重保险：以 URL videoId 为准校验，旧播放器数据/错误响应一律丢弃重取
        if (pr?.videoDetails?.videoId !== videoId) {
          const html = await fetch(location.href).then(r => r.text()).catch(() => '');
          const fresh = extractJsonObject(html, 'ytInitialPlayerResponse');
          pr = fresh?.videoDetails?.videoId === videoId ? fresh : null;
        }
        const tracks = getCaptionTracks(pr);
        const title = pr?.videoDetails?.title ?? document.title;
        return { source: 'youtube', videoId, title, tracks };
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
