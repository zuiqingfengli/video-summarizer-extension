import { browser } from 'wxt/browser';
import type { Summary } from './types';

type Store = Pick<typeof browser.storage.local, 'get' | 'set'>;
export function cacheKey(p: { source: string; videoId: string; provider: string; lang: string }) {
  return `sum:${p.source}:${p.videoId}:${p.provider}:${p.lang}`;
}
export async function getCached(key: string, storage: Store = browser.storage.local): Promise<Summary | null> {
  const r = await storage.get(key);
  return (r?.[key] as Summary) ?? null;
}
export async function setCached(key: string, s: Summary, storage: Store = browser.storage.local) {
  await storage.set({ [key]: { ...s, _cachedAt: Date.now() } });
}
