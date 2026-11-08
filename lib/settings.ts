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
  asrEndpoint: 'https://api.siliconflow.cn/v1',
  asrApiKey: '',
  asrModel: 'FunAudioLLM/SenseVoiceSmall',
  embedEnabled: false,
  embedEndpoint: 'https://api.siliconflow.cn/v1',
  embedApiKey: '',
  embedModel: 'BAAI/bge-m3',
});
const KEY = 'settings';

export async function getSettings(storage: KVStore = browser.storage.local): Promise<Settings> {
  const raw = await storage.get(KEY);
  const saved = raw?.[KEY];
  return { ...DEFAULT_SETTINGS, ...(typeof saved === 'object' && saved !== null ? saved : {}) };
}
export async function saveSettings(s: Partial<Settings>, storage: KVStore = browser.storage.local) {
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
    asrEndpoint: typeof s?.asrEndpoint === 'string' ? s.asrEndpoint : '',
    asrApiKey: typeof s?.asrApiKey === 'string' ? s.asrApiKey : '',
    asrModel: typeof s?.asrModel === 'string' ? s.asrModel : '',
    embedEnabled: !!s?.embedEnabled,
    embedEndpoint: typeof s?.embedEndpoint === 'string' ? s.embedEndpoint : '',
    embedApiKey: typeof s?.embedApiKey === 'string' ? s.embedApiKey : '',
    embedModel: typeof s?.embedModel === 'string' ? s.embedModel : '',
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
// 端点合法性：仅 http(s)；http 只允许本机回环（本地 Ollama 等）——远程明文 http
// 会把 API Key 与字幕明文发到网络上，直接拒绝。返回原因供 UI 精准提示。
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return LOOPBACK_HOSTS.has(h) || h.endsWith('.localhost');
}
export type EndpointCheck = { ok: true } | { ok: false; reason: 'scheme' | 'insecure' };
export function validateEndpoint(endpoint: string): EndpointCheck {
  let u: URL;
  try { u = new URL(String(endpoint ?? '').trim()); } catch { return { ok: false, reason: 'scheme' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'scheme' };
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) return { ok: false, reason: 'insecure' };
  return { ok: true };
}
// 注意：permissions.request 必须在用户手势上下文（options 页点击）中调用，
// 在 service worker 中调用会被 Chrome 拒绝——调用方约束见 options 页保存逻辑。
export async function ensureEndpointPermission(
  endpoint: string,
  perms: Pick<typeof browser.permissions, 'contains' | 'request'> = browser.permissions,
): Promise<boolean> {
  const origin = endpointOrigin(endpoint);
  if (!origin || !perms) return false;
  // 非法 / 不安全的端点不申请 host 权限：没有权限，后续 SW 直连也会被拦，
  // 从源头阻止向明文远程端点发请求
  if (!validateEndpoint(endpoint).ok) return false;
  try {
    const perm = { origins: [`${origin}/*`] };
    if (await perms.contains(perm)) return true;
    return await perms.request(perm);
  } catch { return false; }
}
