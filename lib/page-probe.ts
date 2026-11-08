// content script 的隔离世界读不到页面 JS 变量（ytInitialPlayerResponse、__INITIAL_STATE__）。
// 注入 <script> 在页面世界取值，postMessage 传回。
//
// 安全模型：注入脚本只允许执行「命名探针」——探针体是下方 PROBE_SOURCES 里的固定源码，
// 调用方只能传 ProbeName，不能传任意表达式字符串，从根上消除页面世界 eval/注入面。

export type ProbeName =
  | 'youtubePlayerResponse'
  | 'bilibiliInitialState'
  | 'bilibiliMultiPageCurrent'
  | 'ytcfgApiKey'
  | 'ytcfgClientVersion';

// 每个探针 = 一段固定、可审阅的页面世界表达式。新增需求时在此登记，不要在调用处拼表达式。
const PROBE_SOURCES: Record<ProbeName, string> = {
  // getPlayerResponse 始终反映当前播放器实例（SPA 换视频后全局变量可能仍是旧视频的）
  youtubePlayerResponse:
    'document.querySelector("#movie_player")?.getPlayerResponse?.() ?? window.ytInitialPlayerResponse',
  bilibiliInitialState: 'window.__INITIAL_STATE__',
  bilibiliMultiPageCurrent:
    "(()=>{const cur=document.querySelector('#multi_page .cur-page,#multi_page li.on,#multi_page li.cur');if(!cur)return 0;const list=Array.from(document.querySelectorAll('#multi_page li'));const i=list.indexOf(cur);return i>=0?i+1:0})()",
  ytcfgApiKey:
    "window.ytcfg?.get?.('INNERTUBE_API_KEY') ?? window.ytcfg?.data_?.INNERTUBE_API_KEY ?? null",
  ytcfgClientVersion:
    "window.ytcfg?.get?.('INNERTUBE_CLIENT_VERSION') ?? window.ytcfg?.data_?.INNERTUBE_CLIENT_VERSION ?? null",
};

export const PROBE_NAMES = Object.keys(PROBE_SOURCES) as ProbeName[];

export function isProbeName(name: string): name is ProbeName {
  return Object.hasOwn(PROBE_SOURCES, name);
}

export function buildProbeSource(name: ProbeName, nonce: string): string {
  if (!isProbeName(name)) throw new Error(`unknown probe: ${String(name)}`);
  const expr = PROBE_SOURCES[name];
  return `(function(){try{var r=(${expr});window.postMessage({__vsProbe:${JSON.stringify(nonce)},value:r==null?null:JSON.parse(JSON.stringify(r))},'*')}catch(e){window.postMessage({__vsProbe:${JSON.stringify(nonce)},value:null},'*')}})();`;
}

// 高熵 nonce：页面里任何脚本都能读到注入的 <script> 文本并伪造 postMessage，
// 用 crypto 随机数（而非可预测的 Math.random 拼接）提高伪造成本。
export function makeProbeNonce(): string {
  try {
    const a = new Uint32Array(4);
    crypto.getRandomValues(a);
    return Array.from(a, n => n.toString(36)).join('');
  } catch {
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

export function probePage<T>(name: ProbeName, timeoutMs = 3000): Promise<T | null> {
  const nonce = makeProbeNonce();
  return new Promise(resolve => {
    const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
    const onMsg = (e: MessageEvent) => {
      // 双重校验：来源窗口 + 同源 origin + 一次性 nonce——页面内第三方脚本即便
      // 猜到 nonce 也无法从别的 origin 投递（跨源 postMessage 的 e.origin 不同）
      if (e.source === window && e.origin === location.origin && e.data?.__vsProbe === nonce) {
        cleanup(); resolve(e.data.value);
      }
    };
    const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', onMsg); };
    window.addEventListener('message', onMsg);
    const el = document.createElement('script');
    el.textContent = buildProbeSource(name, nonce);
    (document.documentElement || document.head).appendChild(el);
    el.remove();
  });
}
