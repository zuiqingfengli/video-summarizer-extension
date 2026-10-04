import type { TranscriptResult } from './types';

// SW 内存中的 transcript 缓存：问答/导出/导图复用，避免重复回源。
// SW 被杀后 Map 丢失，调用方 miss 时走 defaultFetchTranscript 回源兜底。
const MAX = 8;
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

export function putTranscript(k: string, t: TranscriptResult): void {
  if (store.has(k)) store.delete(k); // LRU：移到最新
  store.set(k, t);
  while (store.size > MAX) store.delete(store.keys().next().value!);
}

export function getTranscript(k: string): TranscriptResult | undefined {
  const t = store.get(k);
  if (t) { store.delete(k); store.set(k, t); } // 命中也刷新热度
  return t;
}

// 测试钩子：store 是模块级单例，用例间必须清空
export function _clearTranscriptStore(): void { store.clear(); }
