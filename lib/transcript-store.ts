import type { KVStore, TranscriptResult } from './types';

// transcript 双级缓存：SW 内存 Map（热路径同步命中）+ storage.local 持久层。
// 本地 ASR 转写一条 45 分钟视频要跑几十分钟——SW 被杀后内存 Map 丢失，若
// 「回源」兜底意味着重下音频重跑转写，不可接受；故写穿持久层，SW 重启后
// loadTranscript 一次 storage 读即恢复。TTL 与 cache.ts 治理口径一致。
const MAX = 8;
const PERSIST = 'tr:';
const TTL_MS = 30 * 24 * 3600_000;
const store = new Map<string, TranscriptResult>();

// B站多 P 视频共享 bvid，cid 必须并入标识——与总结缓存键的 vid 推导保持一致。
// cid 缺失（页面状态提取失败）时退化为 -p{n} 分 P 序号，避免多 P 视频互相串缓存。
export function videoStoreId(source: string, videoId: string, cid?: number, p?: number): string {
  if (source !== 'bilibili') return videoId;
  return cid ? `${videoId}-c${cid}` : `${videoId}-p${p ?? 1}`;
}

export function transcriptKey(source: string, videoId: string, cid?: number, p?: number): string {
  return `${source}:${videoStoreId(source, videoId, cid, p)}`;
}

export function putTranscript(k: string, t: TranscriptResult, storage?: KVStore): void {
  if (store.has(k)) store.delete(k); // LRU：移到最新
  store.set(k, t);
  while (store.size > MAX) store.delete(store.keys().next().value!);
  // 写穿持久层；partial（残缺转写）不落盘——下次应重试拿全量而非命中残缺
  if (storage && !t.partial) {
    storage.set({ [PERSIST + k]: { ...t, _cachedAt: Date.now() } }).catch(() => {});
  }
}

export function getTranscript(k: string): TranscriptResult | undefined {
  const t = store.get(k);
  if (t) { store.delete(k); store.set(k, t); } // 命中也刷新热度
  return t;
}

// 二级读：内存 miss → storage.local；命中回填内存（LRU 热度语义同 getTranscript）。
// 过期/空载荷按 miss 处理（顺手清掉过期条目）
export async function loadTranscript(k: string, storage: KVStore): Promise<TranscriptResult | undefined> {
  const hit = getTranscript(k);
  if (hit) return hit;
  try {
    const r = await storage.get(PERSIST + k);
    const v = r?.[PERSIST + k] as (TranscriptResult & { _cachedAt?: number }) | undefined;
    if (!v?.segments?.length) return undefined;
    if (typeof v._cachedAt === 'number' && Date.now() - v._cachedAt > TTL_MS) {
      storage.remove(PERSIST + k).catch(() => {});
      return undefined;
    }
    const { _cachedAt, ...t } = v;
    if (store.has(k)) store.delete(k);
    store.set(k, t);
    while (store.size > MAX) store.delete(store.keys().next().value!);
    return t;
  } catch {
    return undefined;
  }
}

// 测试钩子：store 是模块级单例，用例间必须清空
export function _clearTranscriptStore(): void { store.clear(); }
