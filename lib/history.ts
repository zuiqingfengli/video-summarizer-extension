import { browser } from 'wxt/browser';
import type { CacheMeta, KVStore } from './types';

// 视频原始 URL：历史页"打开视频"与导出 MD 共用（B站带分 P）
export function videoUrl(source: string, videoId: string, p?: number): string {
  if (source === 'bilibili') {
    return `https://www.bilibili.com/video/${videoId}${p && p > 1 ? `?p=${p}` : ''}`;
  }
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export interface HistoryEntry {
  key: string;        // storage 键（删除用）
  kind: 'sum' | 'mm';
  title: string;      // 缓存元数据 _title；旧条目缺失时退回 vid
  source: string;
  vid: string;
  url: string;
  provider: string;
  model: string;
  lang: string;
  cachedAt: number;
}

// 解析 sum:{source}:{vid}:{provider}:{model}:{lang} —— model 可能含 ':'
// （自定义端点模型名），按首尾锚定中间段
function parseKey(key: string): Omit<HistoryEntry, 'title' | 'url' | 'cachedAt'> | null {
  const parts = key.split(':');
  if (parts.length < 6) return null;
  const kind = parts[0] as 'sum' | 'mm';
  if (kind !== 'sum' && kind !== 'mm') return null;
  return {
    key, kind,
    source: parts[1],
    vid: parts[2],
    provider: parts[3],
    lang: parts[parts.length - 1],
    model: parts.slice(4, -1).join(':'),
  };
}

// 历史列表：扫 sum:/mm: 前缀键，按 _cachedAt 倒序
export async function listHistory(storage: KVStore = browser.storage.local): Promise<HistoryEntry[]> {
  const all = await storage.get(null);
  const out: HistoryEntry[] = [];
  for (const [key, raw] of Object.entries(all)) {
    const meta = parseKey(key);
    if (!meta) continue;
    const v = raw as CacheMeta | undefined;
    out.push({
      ...meta,
      title: v?._title || meta.vid,
      url: v?._url ?? '',
      cachedAt: typeof v?._cachedAt === 'number' ? v._cachedAt : 0,
    });
  }
  return out.sort((a, b) => b.cachedAt - a.cachedAt);
}

export async function deleteHistoryEntry(key: string, storage: KVStore = browser.storage.local) {
  await storage.remove(key);
}
