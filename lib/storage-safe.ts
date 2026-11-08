import type { KVStore } from './types';

// storage.local 默认配额约 10MB（MV3 未申请 unlimitedStorage 时）。写入可能抛
// QuotaExceededError；这类错误应「回收空间后重试」，与真正的逻辑错误区分——后者
// 上抛/吞掉都不能悄悄当成配额问题。
export function isQuotaError(e: unknown): boolean {
  const name = String((e as { name?: unknown })?.name ?? '');
  const msg = String((e as { message?: unknown })?.message ?? e ?? '');
  return name === 'QuotaExceededError' || /quota|quota_bytes|exceeded/i.test(msg);
}

// 回收可再生成的数据（总结/导图缓存 + transcript 持久层），按 _cachedAt 从旧到新删，
// 至少删掉可回收项的一半。qa: 是用户问答资产，不参与自动回收——与 CLEAR_CACHE 口径
// 保持一致（只清 sum:/mm:/tr:），避免配额压力下误删用户数据。
export async function reclaimStorage(storage: KVStore, ratio = 0.5): Promise<number> {
  let all: Record<string, unknown>;
  try { all = await storage.get(null); } catch { return 0; }
  const reclaimable = Object.entries(all)
    .filter(([k, v]) => /^(sum:|mm:|tr:|qemb:)/.test(k) && typeof (v as { _cachedAt?: unknown })?._cachedAt === 'number')
    .sort((a, b) => ((a[1] as { _cachedAt: number })._cachedAt - (b[1] as { _cachedAt: number })._cachedAt));
  if (!reclaimable.length) return 0;
  // 至少删掉可回收项的一半（向上取整，多腾一点空间），最少 1 条
  const drop = reclaimable.slice(0, Math.max(1, Math.ceil(reclaimable.length * ratio))).map(([k]) => k);
  try { await storage.remove(drop); } catch { return 0; }
  return drop.length;
}

// 带配额自愈的写入：配额错误 → 回收一半可再生成数据 → 重试一次。
// 仍失败或不属配额错误则返回 false（调用方按「缓存未写入」处理，绝不让写缓存失败
// 打断主流程——总结结果照常返回，只是没落盘）。
export async function safeSet(storage: KVStore, items: Record<string, unknown>): Promise<boolean> {
  try {
    await storage.set(items);
    return true;
  } catch (e) {
    if (!isQuotaError(e)) return false;
    await reclaimStorage(storage, 0.5);
    try {
      await storage.set(items);
      return true;
    } catch {
      return false;
    }
  }
}
