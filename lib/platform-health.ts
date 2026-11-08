// 平台接口健康/漂移监测：记录各上游接口（YouTube 字幕、B站字幕、联网搜索）每次提取
// 的成败，供诊断页展示成功率并在「连续失败/成功率骤降」时提示疑似平台改版。
//
// 设计要点：
// - 纯函数状态机（applyHealthEvent/decode/aggregate）可单测，存储读写只在 record/load 层。
// - 只记「失败」进 recent 环形，避免高频成功把失败挤掉。
// - 写入走 safeSet（配额错自动回收旧缓存重试），且 recordHealth 内部吞异常——健康监测
//   绝不能把一次成功的总结变成报错。
import type { KVStore } from './types';
import { safeSet } from './storage-safe';

export type HealthPlatform = 'youtube' | 'bilibili' | 'websearch';
export type HealthStatus = 'ok' | 'degraded' | 'drift';

export const HEALTH_KEY = 'health:v1';
export const HEALTH_RECENT_MAX = 20;
// 漂移判定阈值：连续失败 ≥3，或样本 ≥5 且成功率 <50%
export const DRIFT_CONSEC_FAIL = 3;
export const DRIFT_WINDOW_MIN = 5;
export const DRIFT_SUCC_RATE = 0.5;
// 降级判定：出现失败，或成功率 <80%
export const DEGRADED_SUCC_RATE = 0.8;

export interface HealthRouteStat {
  ok: number;
  fail: number;
  consecFail: number;
  lastOkAt: number | null;
  lastFailAt: number | null;
}
export interface HealthRecent {
  platform: HealthPlatform;
  route: string;
  at: number;
}
export interface HealthState {
  version: 1;
  routes: Record<string, HealthRouteStat>;
  recent: HealthRecent[];
}
export interface PlatformHealth {
  platform: HealthPlatform;
  status: HealthStatus;
  ok: number;
  fail: number;
  successRate: number | null;
  routes: { route: string; stat: HealthRouteStat }[];
}

const routeId = (p: HealthPlatform, r: string) => `${p}.${r}`;

export function emptyHealth(): HealthState {
  return { version: 1, routes: {}, recent: [] };
}

// 纯状态迁移：成功清零连续失败；失败累加连续失败并进 recent 环形。
export function applyHealthEvent(
  state: HealthState, platform: HealthPlatform, route: string, ok: boolean, at = Date.now(),
): HealthState {
  const id = routeId(platform, route);
  const prev = state.routes[id] ?? { ok: 0, fail: 0, consecFail: 0, lastOkAt: null, lastFailAt: null };
  const next: HealthRouteStat = ok
    ? { ...prev, ok: prev.ok + 1, consecFail: 0, lastOkAt: at }
    : { ...prev, fail: prev.fail + 1, consecFail: prev.consecFail + 1, lastFailAt: at };
  const recent = ok ? state.recent : [{ platform, route, at }, ...state.recent].slice(0, HEALTH_RECENT_MAX);
  return { version: 1, routes: { ...state.routes, [id]: next }, recent };
}

export function decodeHealth(raw: unknown): HealthState {
  if (!raw || typeof raw !== 'object') return emptyHealth();
  const r = raw as Partial<HealthState>;
  if (r.version !== 1 || !r.routes || typeof r.routes !== 'object') return emptyHealth();
  return {
    version: 1,
    routes: r.routes as Record<string, HealthRouteStat>,
    recent: Array.isArray(r.recent) ? r.recent.slice(0, HEALTH_RECENT_MAX) : [],
  };
}

export async function loadHealth(storage: KVStore): Promise<HealthState> {
  try {
    const got = await storage.get(HEALTH_KEY);
    return decodeHealth(got?.[HEALTH_KEY]);
  } catch {
    return emptyHealth();
  }
}

export async function recordHealth(
  storage: KVStore, platform: HealthPlatform, route: string, ok: boolean, at = Date.now(),
): Promise<void> {
  try {
    const cur = await loadHealth(storage);
    await safeSet(storage, { [HEALTH_KEY]: applyHealthEvent(cur, platform, route, ok, at) });
  } catch {
    /* 健康监测绝不影响主流程 */
  }
}

function statusOf(routes: HealthRouteStat[]): HealthStatus {
  if (!routes.length) return 'ok';
  const ok = routes.reduce((s, r) => s + r.ok, 0);
  const fail = routes.reduce((s, r) => s + r.fail, 0);
  const total = ok + fail;
  const maxConsec = routes.reduce((m, r) => Math.max(m, r.consecFail), 0);
  const rate = total ? ok / total : null;
  if (maxConsec >= DRIFT_CONSEC_FAIL) return 'drift';
  if (total >= DRIFT_WINDOW_MIN && rate !== null && rate < DRIFT_SUCC_RATE) return 'drift';
  if (maxConsec >= 1 || (rate !== null && rate < DEGRADED_SUCC_RATE)) return 'degraded';
  return 'ok';
}

// 按平台聚合（YouTube / B站 / 联网搜索），产出诊断页可直接渲染的状态列表。
export function platformHealths(state: HealthState): PlatformHealth[] {
  const platforms: HealthPlatform[] = ['youtube', 'bilibili', 'websearch'];
  return platforms.map(platform => {
    const prefix = `${platform}.`;
    const routes = Object.entries(state.routes)
      .filter(([id]) => id.startsWith(prefix))
      .map(([id, stat]) => ({ route: id.slice(prefix.length), stat }));
    const ok = routes.reduce((s, x) => s + x.stat.ok, 0);
    const fail = routes.reduce((s, x) => s + x.stat.fail, 0);
    const total = ok + fail;
    return {
      platform,
      status: statusOf(routes.map(x => x.stat)),
      ok,
      fail,
      successRate: total ? ok / total : null,
      routes,
    };
  });
}

// 取一组平台健康的最严重状态（drift > degraded > ok）——诊断页顶部横幅据此决定是否告警。
export function worstStatus(list: PlatformHealth[]): HealthStatus {
  if (list.some(p => p.status === 'drift')) return 'drift';
  if (list.some(p => p.status === 'degraded')) return 'degraded';
  return 'ok';
}
