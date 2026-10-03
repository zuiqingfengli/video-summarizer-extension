import { browser } from 'wxt/browser';
import type { Settings } from './types';

export const DEFAULT_SETTINGS: Settings = {
  providerMode: 'auto',
  endpoint: 'https://api.deepseek.com',
  apiKey: '',
  model: 'deepseek-chat',
  summaryLanguage: 'zh',
};
const KEY = 'settings';
type Store = Pick<typeof browser.storage.local, 'get' | 'set'>;

export async function getSettings(storage: Store = browser.storage.local): Promise<Settings> {
  const raw = await storage.get(KEY);
  return { ...DEFAULT_SETTINGS, ...(raw?.[KEY] ?? {}) };
}
export async function saveSettings(s: Settings, storage: Store = browser.storage.local) {
  await storage.set({ [KEY]: s });
}
export function endpointOrigin(endpoint: string): string | null {
  try { return new URL(endpoint).origin; } catch { return null; }
}
export async function ensureEndpointPermission(endpoint: string): Promise<boolean> {
  const origin = endpointOrigin(endpoint);
  if (!origin || !browser.permissions) return false;
  const perm = { origins: [`${origin}/*`] };
  if (await browser.permissions.contains(perm)) return true;
  return browser.permissions.request(perm);
}
