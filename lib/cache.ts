import { browser } from 'wxt/browser';
import type { KVStore, Summary } from './types';

export function cacheKey(p: { source: string; videoId: string; provider: string; model: string; lang: string }) {
  return `sum:${p.source}:${p.videoId}:${p.provider}:${p.model}:${p.lang}`;
}
export async function getCached(key: string, storage: KVStore = browser.storage.local): Promise<Summary | null> {
  const r = await storage.get(key);
  return (r?.[key] as Summary) ?? null;
}
export async function setCached(key: string, s: Summary, storage: KVStore = browser.storage.local) {
  await storage.set({ [key]: { ...s, _cachedAt: Date.now() } });
}
