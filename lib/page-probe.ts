// content script 的隔离世界读不到页面 JS 变量（ytInitialPlayerResponse、__INITIAL_STATE__）。
// 注入 <script> 在页面世界取值，postMessage 传回。

export function buildProbeSource(expr: string, nonce: string): string {
  return `(function(){try{var r=(${expr});window.postMessage({__vsProbe:${JSON.stringify(nonce)},value:r==null?null:JSON.parse(JSON.stringify(r))},'*')}catch(e){window.postMessage({__vsProbe:${JSON.stringify(nonce)},value:null},'*')}})();`;
}

export function probePage<T>(expr: string, timeoutMs = 3000): Promise<T | null> {
  const nonce = Math.random().toString(36).slice(2);
  return new Promise(resolve => {
    const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
    const onMsg = (e: MessageEvent) => {
      if (e.source === window && e.data?.__vsProbe === nonce) { cleanup(); resolve(e.data.value); }
    };
    const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', onMsg); };
    window.addEventListener('message', onMsg);
    const el = document.createElement('script');
    el.textContent = buildProbeSource(expr, nonce);
    (document.documentElement || document.head).appendChild(el);
    el.remove();
  });
}
