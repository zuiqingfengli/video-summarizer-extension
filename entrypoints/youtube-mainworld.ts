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
  },
});
