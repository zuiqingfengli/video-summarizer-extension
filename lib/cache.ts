import { browser } from 'wxt/browser';
import type { KVStore, Summary } from './types';

// prefix 区分数据类型：sum=总结、mm=思维导图——同视频同 provider 下导图不串总结缓存
export function cacheKey(p: { source: string; videoId: string; provider: string; model: string; lang: string }, prefix = 'sum') {
  return `${prefix}:${p.source}:${p.videoId}:${p.provider}:${p.model}:${p.lang}`;
}
export async function getCached<T = Summary>(key: string, storage: KVStore = browser.storage.local): Promise<T | null> {
  const r = await storage.get(key);
  return (r?.[key] as T) ?? null;
}
export async function setCached<T extends object>(key: string, s: T, storage: KVStore = browser.storage.local) {
  await storage.set({ [key]: { ...s, _cachedAt: Date.now() } });
}
