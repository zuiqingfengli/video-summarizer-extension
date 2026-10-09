import type { KVStore } from './types';

// 本地诊断：各操作路径的成败计数 + 最近失败环形日志。
// 外部接口（Innertube 版本、WBI 签名、ASR 端点、搜索选择器）会随时间腐化，
// 回归排查时先来这里看是哪一级挂了，而不是盲猜。
export const DIAG_KEY = 'diag:v1';
const RECENT_MAX = 30;
const MSG_MAX = 160;

export interface DiagEntry {
  at: number;
  path: string;      // 'sum.bilibili' / 'tr.youtube' / 'ask.youtube' / 'share' …
  code?: string;     // VideoSummaryError code（errorResult 已带）
  msg: string;
}

export interface DiagData {
  counters: Record<string, { ok: number; fail: number }>;
  recent: DiagEntry[]; // 新在前，封顶 RECENT_MAX
}

// 读：结构损坏一律回空（诊断数据丢了不可惜，绝不能弄垮调用方）
export async function loadDiag(storage: KVStore): Promise<DiagData> {
  const j = await storage.get(DIAG_KEY);
  const d = j?.[DIAG_KEY];
  return {
    counters: d?.counters && typeof d.counters === 'object' ? d.counters : {},
    recent: Array.isArray(d?.recent) ? d.recent : [],
  };
}

// 写：fire-and-forget 设计——任何存储异常都吞掉，诊断永不阻塞主流程
export async function recordOutcome(
  storage: KVStore,
  path: string,
  ok: boolean,
  err?: { code?: string; message?: string } | unknown,
): Promise<void> {
  try {
    const d = await loadDiag(storage);
    let c = d.counters[path];
    if (!c) {
      c = { ok: 0, fail: 0 };
      d.counters[path] = c;
    }
    if (ok) {
      c.ok++;
    } else {
      c.fail++;
      const e = err as { code?: string; message?: string } | undefined;
      const msg = String(e?.message ?? '').slice(0, MSG_MAX);
      d.recent.unshift({ at: Date.now(), path, code: e?.code, msg });
      if (d.recent.length > RECENT_MAX) d.recent.length = RECENT_MAX;
    }
    await storage.set({ [DIAG_KEY]: d });
  } catch { /* 诊断写入失败不可外传 */ }
}

export async function clearDiag(storage: KVStore): Promise<void> {
  await storage.remove(DIAG_KEY);
}
