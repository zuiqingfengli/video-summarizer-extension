// HTTP 通用小件：429/Retry-After 退避的共享解析，ASR 分片与 LLM 请求复用

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Retry-After 解析：秒数优先，兼容 HTTP-date；缺失/非法回退指数档（2s/4s/8s…）。
// 上限 capMs 防异常长等（恶意或畸形响应不让 UI 永久挂起）
export function retryAfterMs(res: { headers?: { get?: (name: string) => string | null } }, attempt: number, capMs = 30_000): number {
  const raw = res?.headers?.get?.('retry-after');
  let ms = NaN;
  if (raw != null && raw !== '') {
    const sec = Number(raw);
    if (Number.isFinite(sec)) ms = Math.max(0, sec * 1000);
    else {
      const t = Date.parse(raw);
      if (Number.isFinite(t)) ms = Math.max(0, t - Date.now());
    }
  }
  if (!Number.isFinite(ms)) ms = 2000 * 2 ** attempt;
  return Math.min(ms, capMs);
}
