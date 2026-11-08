// YouTube Innertube 客户端轮换的「可配置 + 自愈」参数层。
//
// 背景：字幕第四级靠 INNERTUBE 客户端（ANDROID/IOS/MWEB）轮换，clientVersion 是硬编码，
// 平台升级后旧版本号会失效，只能等发新版。把「客户端清单」与「上次可用客户端」放进
// storage：
//   - 高级用户/维护者可在不改发版的情况下覆盖客户端清单（ytcfg:clients，JSON 数组）；
//   - 记住上次成功轮换到的客户端（ytcfg:lastgood），下次优先尝试（规避已知坏客户端），
//     失败仍自动继续向其后的客户端轮换——这就是「自愈」的最小闭环。
// 所有读写失败都回退默认，绝不影响字幕抓取主流程。
import type { KVStore } from './types';
import { safeSet } from './storage-safe';

export interface YtClient {
  tag: string;
  name: string;
  ver: string;
  id: string;
  extra?: Record<string, unknown>;
}

export const YT_CLIENTS_KEY = 'ytcfg:clients';
export const YT_LASTGOOD_KEY = 'ytcfg:lastgood';
export const MAX_YT_CLIENTS = 8;

export const DEFAULT_YT_CLIENTS: YtClient[] = [
  { tag: 'droid', name: 'ANDROID', ver: '20.10.38', id: '3', extra: { androidSdkVersion: 34 } },
  { tag: 'ios', name: 'IOS', ver: '20.10.4', id: '5', extra: { deviceModel: 'iPhone16,2' } },
  { tag: 'mweb', name: 'MWEB', ver: '2.20250311.03.00', id: '2', extra: {} },
];

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

// 校验并归一化外部覆盖的客户端清单；缺任一必填即丢弃该项；全空返回 null（用默认）
export function normalizeClients(input: unknown): YtClient[] | null {
  if (!Array.isArray(input)) return null;
  const out: YtClient[] = [];
  for (const item of input.slice(0, MAX_YT_CLIENTS)) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const tag = str(o.tag);
    const name = str(o.name);
    const ver = str(o.ver);
    const id = str(o.id);
    if (!tag || !name || !ver || !id) continue;
    const extra =
      o.extra && typeof o.extra === 'object' && !Array.isArray(o.extra)
        ? (o.extra as Record<string, unknown>)
        : {};
    out.push({ tag, name, ver, id, extra });
  }
  return out.length ? out : null;
}

export async function loadYtClients(storage: KVStore): Promise<YtClient[]> {
  try {
    const got = await storage.get(YT_CLIENTS_KEY);
    return normalizeClients(got?.[YT_CLIENTS_KEY]) ?? DEFAULT_YT_CLIENTS;
  } catch {
    return DEFAULT_YT_CLIENTS;
  }
}

// 把上次成功客户端提到最前（其余保持原顺序），实现「优先复用可用客户端」
export function orderClients(clients: YtClient[], lastGoodTag?: string | null): YtClient[] {
  if (!lastGoodTag) return clients;
  const idx = clients.findIndex((c) => c.tag === lastGoodTag);
  if (idx <= 0) return clients;
  return [clients[idx], ...clients.slice(0, idx), ...clients.slice(idx + 1)];
}

export async function loadLastGoodClient(storage: KVStore): Promise<string | null> {
  try {
    const got = await storage.get(YT_LASTGOOD_KEY);
    return str(got?.[YT_LASTGOOD_KEY]);
  } catch {
    return null;
  }
}

// 记录成功客户端；写失败静默（不影响主流程）
export async function recordLastGoodClient(storage: KVStore, tag: string): Promise<void> {
  try {
    await safeSet(storage, { [YT_LASTGOOD_KEY]: tag });
  } catch {
    /* 自愈状态写失败不影响字幕抓取 */
  }
}
