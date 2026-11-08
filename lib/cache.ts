import { browser } from 'wxt/browser';
import type { KVStore, Summary } from './types';
import { safeSet } from './storage-safe';

// prefix 区分数据类型：sum=总结、mm=思维导图——同视频同 provider 下导图不串总结缓存。
// salt 附在 lang 段尾部以 '~' 分隔（取值只允许 \w-，不进新 ':' 段——
// history.parseKey 按首尾锚定 model 中间段，新增尾段会把盐误判成 lang）
export function cacheKey(
  p: { source: string; videoId: string; provider: string; model: string; lang: string; salt?: string },
  prefix = 'sum',
) {
  return `${prefix}:${p.source}:${p.videoId}:${p.provider}:${p.model}:${p.lang}${p.salt ? `~${p.salt}` : ''}`;
}
// 缓存治理：TTL 防止永久命中陈旧数据；MAX_ENTRIES 防写爆 storage.local 配额
// （MV3 默认 10MB，超量按 _cachedAt 淘汰最旧条目）
const TTL_MS = 30 * 24 * 3600_000;
const MAX_ENTRIES = 200;
// 驱逐只针对可再生成的缓存（sum 总结 / mm 导图 / tr 持久化 transcript）；
// qa: 是用户问答历史数据，不能当缓存淘汰
const isCacheKey = (k: string) => k.startsWith('sum:') || k.startsWith('mm:') || k.startsWith('tr:');
const isStale = (cachedAt: unknown) =>
  typeof cachedAt === 'number' && Date.now() - cachedAt > TTL_MS;

export async function getCached<T = Summary>(key: string, storage: KVStore = browser.storage.local): Promise<T | null> {
  const r = await storage.get(key);
  const v = r?.[key] as (T & { _cachedAt?: number }) | undefined;
  if (!v) return null;
  if (isStale(v._cachedAt)) {
    await storage.remove(key).catch(() => {});
    return null;
  }
  return v;
}

// evict 全表扫描 storage.get(null)（会读到 qa: 历史等大块数据）——节流到每
// EVICT_MIN_INTERVAL 最多一次；WeakMap 按 storage 实例分桶，测试的 fakeStorage 互不干扰
const EVICT_MIN_INTERVAL = 60_000;
const lastEvictAt = new WeakMap<object, number>();

export async function setCached<T extends object>(key: string, s: T, storage: KVStore = browser.storage.local) {
  // 配额自愈：写入失败（QUOTA）先回收可再生成数据再重试；仍失败则放弃缓存但不抛——
  // 缓存落盘失败不该把已成功的总结变成报错
  const ok = await safeSet(storage, { [key]: { ...s, _cachedAt: Date.now() } });
  if (!ok) return;
  const now = Date.now();
  if (now - (lastEvictAt.get(storage) ?? 0) >= EVICT_MIN_INTERVAL) {
    lastEvictAt.set(storage, now);
    evict(storage).catch(() => {}); // 淘汰失败不阻塞写入
  }
}

// 惰性驱逐：先清过期，再按 _cachedAt 升序淘汰到 MAX_ENTRIES；只动 sum:/mm: 前缀
async function evict(storage: KVStore) {
  const all = await storage.get(null);
  const entries = Object.entries(all)
    .filter(([k, v]) => isCacheKey(k) && typeof (v as any)?._cachedAt === 'number')
    .sort((a, b) => (a[1] as any)._cachedAt - (b[1] as any)._cachedAt); // 最旧在前
  const stale = entries.filter(([, v]) => isStale((v as any)._cachedAt)).map(([k]) => k);
  const liveEntries = entries.filter(([, v]) => !isStale((v as any)._cachedAt));
  const drop = stale.concat(
    liveEntries.length > MAX_ENTRIES
      ? liveEntries.slice(0, liveEntries.length - MAX_ENTRIES).map(([k]) => k)
      : []
  );
  if (drop.length) await storage.remove(drop);
}
