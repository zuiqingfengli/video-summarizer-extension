import type { CaptionTrack, KVStore, TranscriptResult } from './types';
import { safeSet } from './storage-safe';

// transcript 双级缓存：SW 内存 Map（热路径同步命中）+ storage.local 持久层。
// 云端 ASR 转写一条长视频要跑几分钟且消耗额度——SW 被杀后内存 Map 丢失，若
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

// 显式选轨并入转写身份：同视频不同字幕轨是不同语料，不区分则切轨后
// store 命中旧轨字幕（字幕 tab/问答静默拿到另一轨内容）。
// 自动选轨（undefined）不缀轨标记——与存量键形保持一致
export function trackMark(t?: CaptionTrack): string {
  return t?.languageCode ? `${t.languageCode}${t.kind === 'asr' ? '-asr' : ''}` : '';
}

export function transcriptKey(source: string, videoId: string, cid?: number, p?: number, track?: string): string {
  return `${source}:${videoStoreId(source, videoId, cid, p)}${track ? `-t${track}` : ''}`;
}

export function putTranscript(k: string, t: TranscriptResult, storage?: KVStore): void {
  if (store.has(k)) store.delete(k); // LRU：移到最新
  store.set(k, t);
  while (store.size > MAX) store.delete(store.keys().next().value!);
  // 写穿持久层；partial（残缺转写）不落盘——下次应重试拿全量而非命中残缺
  // 走 safeSet：配额满时回收旧 transcript 后重试，仍失败则静默（不打断主流程）
  if (storage && !t.partial) {
    void safeSet(storage, { [PERSIST + k]: { ...t, _cachedAt: Date.now() } });
  }
}

// 按「转写结果自己的权威身份」写入：resolvedCid（fetch 内部纠错后的值）优先于
// 请求携带的 cid——QA 历史键同样锚定 resolvedCid，这里一致才不会把内容写到
// 不属于它的键下。请求 cid 与 resolvedCid 分歧时双写，两条键都查得到。
export function putTranscriptFor(
  source: string, ref: { videoId: string; cid?: number; p?: number; pickedTrack?: CaptionTrack },
  t: TranscriptResult, storage?: KVStore,
): void {
  // 可疑转写（标题零命中的错轨）不入库——一次坏运程不该把键位长期毒化，
  // 下次打开重试时级联自查仍有机会拿到干净轨
  if (t.suspicious) return;
  const resolved = source === 'bilibili' ? (t.resolvedCid ?? ref.cid) : ref.cid;
  const tm = trackMark(ref.pickedTrack);
  const main = transcriptKey(source, ref.videoId, resolved, ref.p, tm);
  putTranscript(main, t, storage);
  const alt = transcriptKey(source, ref.videoId, ref.cid, ref.p, tm);
  if (alt !== main) putTranscript(alt, t, storage);
}

export function getTranscript(k: string): TranscriptResult | undefined {
  const t = store.get(k);
  if (t) { store.delete(k); store.set(k, t); } // 命中也刷新热度
  return t;
}

// 二级读：内存 miss → storage.local；命中回填内存（LRU 热度语义同 getTranscript）。
// 过期/空载荷按 miss 处理（顺手清掉过期条目）。
// expected 溯源校验：持久层跨会话复活，键若曾被脏状态写歪（错 cid 键下存了别的
// 分P/视频的内容），命中即错——按 videoId/resolvedCid 拒收并清除脏条目
export async function loadTranscript(
  k: string, storage: KVStore,
  expected?: { videoId?: string; cid?: number },
): Promise<TranscriptResult | undefined> {
  const bad = (t: TranscriptResult | undefined) =>
    !!t && ((expected?.videoId !== undefined && t.videoId !== expected.videoId)
      || (expected?.cid !== undefined && t.resolvedCid !== undefined && t.resolvedCid !== expected.cid));
  const hit = getTranscript(k);
  if (hit && !bad(hit)) return hit;
  if (hit) store.delete(k); // 脏内存项拒收并清除
  try {
    const r = await storage.get(PERSIST + k);
    const v = r?.[PERSIST + k] as (TranscriptResult & { _cachedAt?: number }) | undefined;
    if (!v?.segments?.length) return undefined;
    if (bad(v)) { storage.remove(PERSIST + k).catch(() => {}); return undefined; }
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
