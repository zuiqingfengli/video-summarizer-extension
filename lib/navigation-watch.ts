// 轻量 SPA 路由观察器：用 popstate / Navigation API / MutationObserver（标题、分P高亮）
// 取代 B站 每 1.5s 的轮询。只在「当前视频标识（key）变化」时才回调，避免无谓重建面板。
// 纯依赖注入，便于在 happy-dom 下单测。

export interface RouteWatcherDeps {
  /** 返回当前视频标识（含分P），离开视频页返回 null。 */
  getKey: () => string | null;
  /** key 变化时触发（同一个 key 不重复触发）。 */
  onChange: () => void;
  win?: Window & typeof globalThis & { navigation?: any };
  doc?: Document;
  /** >0 时额外挂一个低频兜底轮询（默认 0 = 不轮询）。 */
  intervalMs?: number;
}

export function installRouteWatcher(deps: RouteWatcherDeps): () => void {
  const win = deps.win ?? (window as unknown as Window & typeof globalThis);
  const doc = deps.doc ?? document;
  const intervalMs = deps.intervalMs ?? 0;
  let last = deps.getKey();
  let scheduled = false;
  // 合并同一事件循环内的多次触发为一次 key 比较（MutationObserver 常成批回调）
  const poke = () => {
    if (scheduled) return;
    scheduled = true;
    Promise.resolve().then(() => {
      scheduled = false;
      const k = deps.getKey();
      if (k !== last) {
        last = k;
        deps.onChange();
      }
    });
  };

  const onPop = () => poke();
  win.addEventListener('popstate', onPop);

  const nav: any = (win as any).navigation;
  const onNav = () => poke();
  try { nav?.addEventListener?.('navigatesuccess', onNav); } catch { /* 旧内核无 Navigation API */ }

  let mo: MutationObserver | null = null;
  const MO = (win as any).MutationObserver ?? (globalThis as any).MutationObserver;
  if (MO && doc) {
    const observer = new MO(() => poke());
    mo = observer;
    const titleEl = doc.querySelector('title') ?? doc.head;
    if (titleEl) observer.observe(titleEl, { subtree: true, childList: true, characterData: true });
    // 分P列表高亮切换（点击分P改 URL 但 title 有时滞后）——只观察 class
    const multi = doc.querySelector('#multi_page');
    if (multi) observer.observe(multi, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  if (intervalMs > 0) timer = setInterval(poke, intervalMs);

  return () => {
    win.removeEventListener('popstate', onPop);
    try { nav?.removeEventListener?.('navigatesuccess', onNav); } catch { /* ignore */ }
    mo?.disconnect();
    if (timer) clearInterval(timer);
  };
}
