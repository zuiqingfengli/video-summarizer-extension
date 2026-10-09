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
    // lang 段尾部可带 '~salt'（选轨/自定义 prompt 的身份盐）——盐不是语言，剥掉再入档
    lang: parts[parts.length - 1].split('~')[0],
    model: parts.slice(4, -1).join(':'),
  };
}

// —— 历史索引 ——
// listHistory 全表 get(null) 会顺带读入每条大体积值（sum:/mm: ~10KB、tr: 上百 KB），
// 历史页一次渲染读掉几 MB 磁盘数据。索引键只存小元数据（KB 级），
// 写入侧（setCached 之后）同步维护；索引缺失/损坏时退回全表扫描并重建。
// 漂移容忍：cache.ts evict 删过期键不同步索引——listHistory 按 cachedAt TTL 自行过滤
const IDX_KEY = 'idx:history';
const HISTORY_TTL_MS = 30 * 24 * 3600_000; // 与 cache.ts TTL 一致

function scanHistory(all: Record<string, any>): HistoryEntry[] {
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
  return out;
}

// 缓存写入后登记索引。entries 顺序即写入序；同键重写 = 覆盖更新
export async function recordHistoryEntry(e: HistoryEntry, storage: KVStore = browser.storage.local) {
  try {
    const rec = (await storage.get(IDX_KEY))?.[IDX_KEY] as { entries?: HistoryEntry[] } | undefined;
    // 索引缺失（老版本存量/被清）：先全表重建再加新条——保证 idx 内容完整可信
    const base = Array.isArray(rec?.entries) ? rec.entries : scanHistory(await storage.get(null));
    const entries = base.filter(x => x.key !== e.key);
    entries.push(e);
    await storage.set({ [IDX_KEY]: { entries } });
  } catch { /* 索引失败不阻塞主流程——下次 listHistory 全表兜底 */ }
}

// 历史列表：索引优先，按 cachedAt 倒序；索引不存在时全表扫描 + 重建
export async function listHistory(storage: KVStore = browser.storage.local): Promise<HistoryEntry[]> {
  const idx = (await storage.get(IDX_KEY))?.[IDX_KEY] as { entries?: HistoryEntry[] } | undefined;
  if (Array.isArray(idx?.entries)) {
    const live = idx.entries.filter(e => Date.now() - e.cachedAt < HISTORY_TTL_MS);
    // 有惰性过期的条目就顺手写回——索引自清，别越攒越多
    if (live.length !== idx.entries.length) void storage.set({ [IDX_KEY]: { entries: live } }).catch(() => {});
    return live.sort((a, b) => b.cachedAt - a.cachedAt);
  }
  const out = scanHistory(await storage.get(null));
  void storage.set({ [IDX_KEY]: { entries: out } }).catch(() => {}); // 重建供下次走索引
  return out.sort((a, b) => b.cachedAt - a.cachedAt);
}

export async function deleteHistoryEntry(key: string, storage: KVStore = browser.storage.local) {
  await storage.remove(key);
  // 索引同步摘除——不然已删条目还会在历史页阴魂不散
  try {
    const idx = (await storage.get(IDX_KEY))?.[IDX_KEY] as { entries?: HistoryEntry[] } | undefined;
    if (Array.isArray(idx?.entries)) {
      await storage.set({ [IDX_KEY]: { entries: idx.entries.filter(x => x.key !== key) } });
    }
  } catch { /* 索引同步失败无碍——该键数据已删，列表重建时自然不会复活 */ }
}
