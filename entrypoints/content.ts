import { defineContentScript } from 'wxt/sandbox';
import { browser } from 'wxt/browser';
import { probePage } from '../lib/page-probe';
import { extractBvid } from '../lib/extractors/bilibili';
import { extractJsonObject, getCaptionTracks, type CaptionTrack } from '../lib/extractors/youtube';
import type { VideoRef } from '../lib/types';
import { fetchYoutubeCaptions } from '../lib/youtube-cascade';
import { loadYtClients, loadLastGoodClient, recordLastGoodClient } from '../lib/platform-config';
import { installRouteWatcher } from '../lib/navigation-watch';
import { SummaryPanel } from '../lib/panel/panel';
import { MT, type TabMessage } from '../lib/messages';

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
        const res = await browser.runtime.sendMessage({ type: MT.GET_SETTINGS }) as { settings?: { summaryLanguage?: string } } | undefined;
        return res?.settings?.summaryLanguage;
      } catch { return undefined; }
    };

    // 轻量轨列表探针：只取轨道不抓字幕，供面板下拉选择。
    // B站轨列表来自 player/v2（页面上下文带登录态）——轨列表可能混错轨，
    // 显式选轨是用户唯一的逃生通道；cid 解析沿用 getPayload 的同套身份
    const getTracks = async (): Promise<CaptionTrack[]> => {
      if (isYoutube) {
        const pr = await probePage<any>('youtubePlayerResponse');
        return getCaptionTracks(pr);
      }
      try {
        const pl = await getPayload();
        if (!pl?.videoId || !pl.cid) return [];
        const j = await fetch(
          `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(pl.videoId)}&cid=${pl.cid}`,
          { credentials: 'include' },
        ).then(r => r.json());
        const subs: any[] = Array.isArray(j?.data?.subtitle?.subtitles) ? j.data.subtitle.subtitles : [];
        return subs.map(s => ({
          baseUrl: '',
          languageCode: String(s.lan ?? ''),
          name: String(s.lan_doc ?? ''),
          kind: String(s.lan ?? '').startsWith('ai-') ? 'asr' : undefined,
        }));
      } catch { return []; }
    };

    // payload 在 summarize 时惰性收集：SPA 切换视频后 tracks/cid 取当前页最新值
    const getPayload = async (pickedTrack?: CaptionTrack): Promise<(VideoRef & { tracks?: CaptionTrack[] }) | null> => {
      if (isYoutube) {
        const videoId = new URLSearchParams(location.search).get('v') ?? '';
        // getPlayerResponse 始终反映当前播放器实例（SPA 换视频后全局变量可能仍是旧视频的）
        let pr = await probePage<any>('youtubePlayerResponse');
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
        // v= 必须按参数边界匹配——includes('v=x') 会误中 sv=/ov= 等参数值
        const vParam = (u: string) => u.match(/[?&]v=([^&]+)/)?.[1] === videoId;
        const vcap = () => capturedCaps.filter(c => vParam(c.url)).pop();
        const timedtextUrls = () =>
          (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
            .map(e => e.name)
            .filter(u => u.includes('timedtext') && vParam(u));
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
        const [ytClients, lastGoodTag] = await Promise.all([
          loadYtClients(browser.storage.local),
          loadLastGoodClient(browser.storage.local),
        ]);
        const { segments, track, capFetchError, route } = await fetchYoutubeCaptions(videoId, pr, lang, {
          fetch,
          // 不再序列化整页 DOM（主线程尖峰来源）：交给探针/按需网络抓取
          pageHtml: '',
          fetchPageHtml: async () =>
            htmlCache ||= await fetch(location.href).then(r => r.text()).catch(() => ''),
          probeValue: name => probePage(name),
          timedtextUrls,
          borrowPlayerCaptions,
          buildTag: `b${__BUILD_TS__}`,
          clients: ytClients,
          lastGoodTag,
          parallelFirstStages: true,
        }, pickedTrack);
        // 自愈：记住本次成功的客户端，下次优先复用（失败的仍在后续轮换里自动跳过失败项）
        if (route === 'droid' || route === 'ios' || route === 'mweb') {
          void recordLastGoodClient(browser.storage.local, route);
        }
        // 上面一串 await 期间用户可能已 SPA 切到下一个视频——重读 URL 校验，
        // 漂移则弃（面板侧 alive() 也会拦，这里是把混合身份的 payload 挡在源头）
        if (new URLSearchParams(location.search).get('v') !== videoId) return null;
        return {
          source: 'youtube', videoId, title, tracks, segments, capFetchError, capRoute: route, pickedTrack,
          trackKind: track?.kind === 'asr' ? 'auto' : 'uploaded',
          language: track?.languageCode,
        };
      }
      // bilibili：__INITIAL_STATE__.videoData.pages[p-1].cid 是多 P 视频的正确 cid
      const videoId = extractBvid(location.href) ?? '';
      const urlP = Number(new URLSearchParams(location.search).get('p')) || 1; // ?p=abc/缺失 → 1
      let init = await probePage<any>('bilibiliInitialState');
      // SPA 换视频后 __INITIAL_STATE__ 可能残留旧视频数据（B站路由不更新它）——
      // bvid 与 URL 对不上即脏数据，从服务端渲染的当前页 HTML 重新提取；
      // 仍不匹配则置空，cid 交给 SW 用 view API 兜底解析（避免拿错视频字幕）
      if (init?.videoData?.bvid !== videoId) {
        const html = await fetch(location.href).then(r => r.text()).catch(() => '');
        const fresh = extractJsonObject(html, 'window.__INITIAL_STATE__');
        init = fresh?.videoData?.bvid === videoId ? fresh : null;
      }
      const pages: any[] = init?.videoData?.pages ?? [];
      // 分P序号以 URL ?p 为权威（分P点击一定改 URL）。domP 仅在 URL 没带 ?p
      // 时兜底——SPA 切分P后 DOM 高亮滞后于 URL，无条件覆盖会把旧分P序号当
      // 成本分P，cid/字幕/总结整个串到上一集；且必须落在 pages 范围内
      let p = urlP;
      let pFromDom = false;
      const hasUrlP = new URLSearchParams(location.search).has('p');
      if (pages.length > 1 && !hasUrlP) {
        const domP = Number(await probePage<any>('bilibiliMultiPageCurrent'));
        if (domP >= 1 && domP <= pages.length) { p = domP; pFromDom = true; }
      }
      const cid = pages[p - 1]?.cid ?? init?.videoData?.cid;
      // 同理：probe/fetch 期间导航漂移则弃——B站轮询销毁面板有 ≤1.5s 滞后
      if (extractBvid(location.href) !== videoId) return null;
      return {
        source: 'bilibili', videoId, cid, p,
        title: init?.videoData?.title ?? document.title,
        // document.title 是多P页的"分P级"标题，SW 用它校验 pages[p-1] 归属——
        // 但只在 p 来自 DOM 高亮（URL 无 ?p 兜底）时传：URL 已带权威 ?p 时若
        // title 仍滞后于旧视频，互含校验反而可能把正确的 p 误判成别的分P
        pageTitle: pFromDom ? document.title : undefined,
        pickedTrack,
      };
    };

    // 当前视频标识：YouTube 用 v=；B站把分P ?p 并入（同 bvid 换分P 也是"换视频"）
    const videoKey = (): string | null => {
      const videoId = isYoutube
        ? new URLSearchParams(location.search).get('v')
        : extractBvid(location.href);
      return isYoutube || !videoId
        ? videoId
        : `${videoId}?p=${new URLSearchParams(location.search).get('p') ?? '1'}`;
    };
    const check = () => {
      const key = videoKey();
      // key 未变不重建；换视频/离开视频页销毁旧面板，
      // panel.destroyed 会阻断在飞请求把旧视频结果写进新面板
      if (key === currentVideoId) return;
      currentVideoId = key;
      panel?.destroy();
      // isCurrent 闭包绑定创建时的 key：窗口期内旧面板的在飞请求/回写
      // 由面板 alive() 即时拦截，不等下一次导航事件
      panel = key ? new SummaryPanel(getPayload, getTracks, () => currentVideoId === key) : null;
    };

    // Alt+S 快捷键（SW commands.onCommand 转发）；非视频页 panel 为 null 无操作
    // PROGRESS：总结进度/流式增量，转发面板更新骨架屏与实时输出
    // FETCH_AUDIO：ASR 音频下载走页面上下文——Referer 就是本视频页 URL，
    // 与 B站播放器请求完全一致（SW 直连 bilivideo 会被防盗链 403）。
    // Range 分片回传：消息体有尺寸上限，8MB/片拼装
    browser.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
      const m = msg as TabMessage | undefined;
      if (m?.type === MT.TOGGLE_PANEL) panel?.toggle();
      else if (m?.type === MT.PROGRESS) panel?.onProgress(m);
      else if (m?.type === MT.FETCH_AUDIO) {
        (async () => {
          try {
            const { url, start, end } = m;
            const res = await fetch(String(url), {
              headers: { Range: `bytes=${Number(start) || 0}-${Number(end) || 0}` },
            });
            if (!res.ok && res.status !== 206) {
              sendResponse({ ok: false, error: `HTTP ${res.status}` });
              return;
            }
            const blob = await res.blob();
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => resolve(String(fr.result));
              fr.onerror = () => reject(new Error('read failed'));
              fr.readAsDataURL(blob);
            });
            // Content-Range: bytes a-b/total → 解析总长。206 但缺 Content-Range
            // 属畸形响应——total 回 0，让 SW 视为未知长度继续分片到文件尾，
            // 否则会把多片文件当单片截断（音频静默缩水）
            const range = /\/(\d+)\s*$/.exec(res.headers.get('Content-Range') ?? '');
            sendResponse({
              ok: true, b64: dataUrl.split(',')[1] ?? '',
              total: range ? Number(range[1]) : 0,
              ranged: res.status === 206,
            });
          } catch (e: any) {
            sendResponse({ ok: false, error: String(e?.message ?? e).slice(0, 120) });
          }
        })();
        return true; // 异步响应
      }
      return undefined as never;
    });

    // SPA 导航：YouTube 有 yt-navigate-finish 事件；B站无可靠事件，
    // 改用路由钩子（popstate / Navigation API）+ 标题/分P MutationObserver，
    // 取代旧的 1.5s 轮询——只在视频 key 变化时重建面板
    window.addEventListener('yt-navigate-finish', check);
    if (!isYoutube) installRouteWatcher({ getKey: videoKey, onChange: check });
    check();
  },
});
