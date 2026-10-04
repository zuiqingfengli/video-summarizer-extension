import { defineContentScript } from 'wxt/sandbox';

// MAIN world 脚本：hook fetch/XHR，截获播放器自身拉取 timedtext 字幕时的响应体。
// 播放器请求自带 pot(PO Token)，重发同一 URL 会被 429 限流——直接拿它的响应，
// 零额外请求。document_start 确保钩子先于播放器安装。
export default defineContentScript({
  matches: ['*://*.youtube.com/watch*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    const post = (url: string, body: unknown) => {
      if (typeof body === 'string' && body && String(url).includes('timedtext')) {
        window.postMessage({ __vsCap: true, url: String(url), body: body.slice(0, 4_000_000) }, location.origin);
      }
    };

    const origFetch = window.fetch;
    window.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
      const p = origFetch.apply(this, args);
      try {
        const url = typeof args[0] === 'string' ? args[0] : (args[0] as Request)?.url;
        if (String(url ?? '').includes('timedtext')) {
          p.then(r => r.clone().text().then(t => post(url!, t))).catch(() => {});
        }
      } catch {}
      return p;
    } as typeof fetch;

    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: any[]) {
      if (String(url).includes('timedtext')) {
        this.addEventListener('load', (ev) => {
          try { post(String(url), (ev.currentTarget as XMLHttpRequest).responseText); } catch {}
        });
      }
      return (origOpen as any).call(this, method, url, ...rest);
    } as typeof XMLHttpRequest.prototype.open;

    // 字幕抓取触发器：content script 发 postMessage 指令，本脚本用播放器 API
    // 临时切换字幕轨（产生 timedtext 请求），再精确恢复原轨道——不点 CC 按钮，
    // 不会弄乱用户的字幕/自动翻译选择（点 CC 会把轨道切到默认轨）
    let capPrev: any;
    window.addEventListener('message', (e) => {
      const d = e.data;
      if (d?.__vsCapCmd === 'trigger') {
        try {
          const p: any = document.querySelector('#movie_player');
          const list = p?.getOption?.('captions', 'tracklist');
          if (Array.isArray(list) && list.length) {
            capPrev = p.getOption('captions', 'track') ?? null;
            const lang = typeof d.lang === 'string' ? d.lang : '';
            const pick = list.find((t: any) =>
              String(t?.languageCode ?? '') === lang || String(t?.languageCode ?? '').startsWith(lang)
            ) ?? list[0];
            p.setOption('captions', 'track', pick);
          }
        } catch {}
      } else if (d?.__vsCapCmd === 'restore' && capPrev !== undefined) {
        try {
          (document.querySelector('#movie_player') as any)?.setOption?.('captions', 'track', capPrev ?? {});
        } catch {}
        capPrev = undefined;
      }
    });
  },
});
