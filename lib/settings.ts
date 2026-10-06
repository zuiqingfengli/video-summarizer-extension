import { browser } from 'wxt/browser';
import type { KVStore, Settings } from './types';

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  providerMode: 'auto',
  endpoint: 'https://api.deepseek.com',
  apiKey: '',
  model: 'deepseek-chat',
  summaryLanguage: 'zh',
  panelDefaultOpen: false,
  autoSummarize: false,
  customPrompt: '',
  asrEnabled: false,
  asrMode: 'api',
  asrEndpoint: 'https://api.groq.com/openai/v1',
  asrApiKey: '',
  asrModel: 'whisper-large-v3-turbo',
  asrLocalModel: 'whisper-base',
  asrLocalDevice: 'auto',
});
const KEY = 'settings';

export async function getSettings(storage: KVStore = browser.storage.local): Promise<Settings> {
  const raw = await storage.get(KEY);
  const saved = raw?.[KEY];
  return { ...DEFAULT_SETTINGS, ...(typeof saved === 'object' && saved !== null ? saved : {}) };
}
export async function saveSettings(s: Settings, storage: KVStore = browser.storage.local) {
  // 字段白名单归一化：SAVE_SETTINGS 消息可被任意扩展上下文伪造，不能信任 options 页的校验
  const clean: Settings = {
    providerMode: s?.providerMode === 'byok' || s?.providerMode === 'nano' ? s.providerMode : 'auto',
    endpoint: typeof s?.endpoint === 'string' ? s.endpoint : '',
    apiKey: typeof s?.apiKey === 'string' ? s.apiKey : '',
    model: typeof s?.model === 'string' ? s.model : '',
    summaryLanguage: s?.summaryLanguage === 'en' ? 'en' : 'zh',
    panelDefaultOpen: !!s?.panelDefaultOpen,
    autoSummarize: !!s?.autoSummarize,
    customPrompt: typeof s?.customPrompt === 'string' ? s.customPrompt : '',
    asrEnabled: !!s?.asrEnabled,
    asrMode: s?.asrMode === 'local' ? 'local' : 'api',
    asrEndpoint: typeof s?.asrEndpoint === 'string' ? s.asrEndpoint : '',
    asrApiKey: typeof s?.asrApiKey === 'string' ? s.asrApiKey : '',
    asrModel: typeof s?.asrModel === 'string' ? s.asrModel : '',
    asrLocalModel: ['whisper-tiny', 'whisper-base', 'whisper-small'].includes(String(s?.asrLocalModel))
      ? String(s.asrLocalModel) : 'whisper-base',
    asrLocalDevice: ['auto', 'webgpu', 'wasm'].includes(String(s?.asrLocalDevice))
      ? (s!.asrLocalDevice as Settings['asrLocalDevice']) : 'auto',
  };
  await storage.set({ [KEY]: clean });
}
export function endpointOrigin(endpoint: string): string | null {
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.hostname}`;
  } catch { return null; }
}
// 注意：permissions.request 必须在用户手势上下文（options 页点击）中调用，
// 在 service worker 中调用会被 Chrome 拒绝——调用方约束见 options 页保存逻辑。
export async function ensureEndpointPermission(
  endpoint: string,
  perms: Pick<typeof browser.permissions, 'contains' | 'request'> = browser.permissions,
): Promise<boolean> {
  const origin = endpointOrigin(endpoint);
  if (!origin || !perms) return false;
  try {
    const perm = { origins: [`${origin}/*`] };
    if (await perms.contains(perm)) return true;
    return await perms.request(perm);
  } catch { return false; }
}
