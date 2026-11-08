import type { KVStore } from './types';
import { safeSet } from './storage-safe';

export type UsageKind = 'summarize' | 'mindmap' | 'ask' | 'share';
export const USAGE_KINDS: UsageKind[] = ['summarize', 'mindmap', 'ask', 'share'];

export interface UsageEvent {
  at: number;
  kind: UsageKind;
  source: 'youtube' | 'bilibili';
  provider: string;
  model?: string;
  inChars: number;
  outChars: number;
  estTokens: number;
}

export interface UsageDay {
  count: Record<UsageKind, number>;
  inChars: number;
  outChars: number;
  estTokens: number;
}

export interface UsageState { version: 1; days: Record<string, UsageDay>; }

export const USAGE_KEY = 'usage:v1';
export const USAGE_MAX_DAYS = 60;

export function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 粗略 token 估算：CJK/全角字符≈1 token，其余（拉丁/数字/空格）≈4 字符/token。
// 仅用于「用了多少」的量级参考，真实计费以服务端账单为准。
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x3040 && cp <= 0x30ff) || // 日文假名
      (cp >= 0x3400 && cp <= 0x4dbf) || // CJK 扩展 A
      (cp >= 0x4e00 && cp <= 0x9fff) || // CJK 基本
      (cp >= 0xf900 && cp <= 0xfaff) || // CJK 兼容
      (cp >= 0xac00 && cp <= 0xd7af) || // 韩文
      (cp >= 0x3000 && cp <= 0x303f) || // CJK 标点
      (cp >= 0xff00 && cp <= 0xffef) // 全角
    ) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

function emptyDay(): UsageDay {
  return { count: { summarize: 0, mindmap: 0, ask: 0, share: 0 }, inChars: 0, outChars: 0, estTokens: 0 };
}

export function applyUsage(state: UsageState | null, ev: UsageEvent, maxDays = USAGE_MAX_DAYS): UsageState {
  const days: Record<string, UsageDay> = state && state.version === 1 && state.days ? { ...state.days } : {};
  const k = dayKey(ev.at);
  const cur = days[k] ?? emptyDay();
  days[k] = {
    count: { ...cur.count, [ev.kind]: (cur.count[ev.kind] ?? 0) + 1 },
    inChars: cur.inChars + Math.max(0, Math.floor(ev.inChars || 0)),
    outChars: cur.outChars + Math.max(0, Math.floor(ev.outChars || 0)),
    estTokens: cur.estTokens + Math.max(0, Math.floor(ev.estTokens || 0)),
  };
  const keys = Object.keys(days).sort();
  if (keys.length > maxDays) for (const old of keys.slice(0, keys.length - maxDays)) delete days[old];
  return { version: 1, days };
}

export function decodeUsage(raw: unknown): UsageState {
  const v = raw as Partial<UsageState> | undefined;
  if (v?.version !== 1 || typeof v?.days !== 'object' || !v?.days) return { version: 1, days: {} };
  return { version: 1, days: v.days as Record<string, UsageDay> };
}

export async function loadUsage(storage: KVStore): Promise<UsageState> {
  try {
    return decodeUsage((await storage.get(USAGE_KEY))?.[USAGE_KEY]);
  } catch {
    return { version: 1, days: {} };
  }
}

export async function recordUsage(storage: KVStore, ev: UsageEvent): Promise<void> {
  try {
    const cur = await loadUsage(storage);
    await safeSet(storage, { [USAGE_KEY]: applyUsage(cur, ev) });
  } catch {
    /* 统计失败绝不影响主流程 */
  }
}

export interface UsageTotals {
  days: number;
  calls: number;
  inChars: number;
  outChars: number;
  estTokens: number;
  byKind: Record<UsageKind, number>;
}

export function usageTotals(state: UsageState, sinceDays?: number, now = Date.now()): UsageTotals {
  const totals: UsageTotals = {
    days: 0, calls: 0, inChars: 0, outChars: 0, estTokens: 0,
    byKind: { summarize: 0, mindmap: 0, ask: 0, share: 0 },
  };
  const cutoff = sinceDays ? dayKey(now - (sinceDays - 1) * 86_400_000) : '';
  for (const [k, d] of Object.entries(state.days)) {
    if (cutoff && k < cutoff) continue;
    totals.days++;
    totals.inChars += d.inChars ?? 0;
    totals.outChars += d.outChars ?? 0;
    totals.estTokens += d.estTokens ?? 0;
    for (const kind of USAGE_KINDS) {
      const n = d.count?.[kind] ?? 0;
      totals.byKind[kind] += n;
      totals.calls += n;
    }
  }
  return totals;
}

// 用量导出为 CSV（日期升序；数值/日期字段，无注入风险）。空状态仅返回表头。
export function usageToCsv(state: UsageState): string {
  const header = 'date,calls,inChars,outChars,estTokens';
  const rows = Object.keys(state.days)
    .sort()
    .map((k) => {
      const d = state.days[k];
      const calls = USAGE_KINDS.reduce((n, kind) => n + (d.count?.[kind] ?? 0), 0);
      return `${k},${calls},${d.inChars ?? 0},${d.outChars ?? 0},${d.estTokens ?? 0}`;
    });
  return [header, ...rows].join('\n');
}
