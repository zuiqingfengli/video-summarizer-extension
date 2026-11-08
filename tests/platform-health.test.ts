import { describe, it, expect } from 'vitest';
import {
  applyHealthEvent, decodeHealth, emptyHealth, loadHealth, recordHealth,
  platformHealths, worstStatus, HEALTH_KEY, HEALTH_RECENT_MAX,
} from '../lib/platform-health';
import type { PlatformHealth } from '../lib/platform-health';
import { fakeStorage } from './fakes';

describe('platform-health 状态机', () => {
  it('成功累加 ok 并重置连续失败', () => {
    let s = emptyHealth();
    s = applyHealthEvent(s, 'youtube', 'tt', false, 1);
    s = applyHealthEvent(s, 'youtube', 'tt', false, 2);
    expect(s.routes['youtube.tt'].consecFail).toBe(2);
    s = applyHealthEvent(s, 'youtube', 'tt', true, 3);
    const st = s.routes['youtube.tt'];
    expect(st.ok).toBe(1);
    expect(st.consecFail).toBe(0);
    expect(st.lastOkAt).toBe(3);
  });

  it('最近失败只收失败且封顶', () => {
    let s = emptyHealth();
    for (let i = 0; i < HEALTH_RECENT_MAX + 5; i++) s = applyHealthEvent(s, 'bilibili', 'subtitle', false, i);
    expect(s.recent.length).toBe(HEALTH_RECENT_MAX);
    s = applyHealthEvent(s, 'bilibili', 'subtitle', true, 999);
    expect(s.recent.length).toBe(HEALTH_RECENT_MAX); // 成功不入 recent
  });

  it('连续失败达阈值 → drift', () => {
    let s = emptyHealth();
    for (let i = 0; i < 3; i++) s = applyHealthEvent(s, 'youtube', 'tt', false, i);
    expect(platformHealths(s)[0].status).toBe('drift');
  });

  it('样本足够且成功率 < 0.5 → drift', () => {
    let s = emptyHealth();
    s = applyHealthEvent(s, 'websearch', 'bing', true, 1);
    s = applyHealthEvent(s, 'websearch', 'bing', true, 2);
    s = applyHealthEvent(s, 'websearch', 'bing', false, 3);
    s = applyHealthEvent(s, 'websearch', 'bing', false, 4);
    s = applyHealthEvent(s, 'websearch', 'bing', false, 5);
    const p = platformHealths(s).find(x => x.platform === 'websearch')!;
    expect(p.successRate).toBeCloseTo(0.4);
    expect(p.status).toBe('drift');
  });

  it('单次失败 → degraded；全绿 → ok', () => {
    let s = emptyHealth();
    s = applyHealthEvent(s, 'youtube', 'gt', false, 1);
    expect(platformHealths(s)[0].status).toBe('degraded');
    let t = emptyHealth();
    for (let i = 0; i < 4; i++) t = applyHealthEvent(t, 'youtube', 'gt', true, i);
    expect(platformHealths(t)[0].status).toBe('ok');
  });

  it('decodeHealth 容错非法数据', () => {
    expect(decodeHealth(null)).toEqual(emptyHealth());
    expect(decodeHealth({ version: 2 })).toEqual(emptyHealth());
    expect(decodeHealth('x' as never)).toEqual(emptyHealth());
  });

  it('recordHealth 持久化后可 loadHealth 读回', async () => {
    const st = fakeStorage();
    await recordHealth(st, 'youtube', 'tt', true, 10);
    await recordHealth(st, 'youtube', 'tt', false, 11);
    const loaded = await loadHealth(st);
    expect(loaded.routes['youtube.tt'].ok).toBe(1);
    expect(loaded.routes['youtube.tt'].fail).toBe(1);
    expect(st._data[HEALTH_KEY]).toBeTruthy();
  });

  it('recordHealth 在损坏 storage 上不抛（fire-and-forget 安全）', async () => {
    const bad = {
      get: async () => { throw new Error('boom'); },
      set: async () => { throw new Error('boom'); },
      remove: async () => {},
    };
    await expect(recordHealth(bad as never, 'youtube', 'tt', true)).resolves.toBeUndefined();
  });
});

describe('worstStatus 聚合（诊断页横幅用）', () => {
  const mk = (platform: PlatformHealth['platform'], status: PlatformHealth['status']): PlatformHealth =>
    ({ platform, status, ok: status === 'ok' ? 1 : 0, fail: status === 'ok' ? 0 : 1, successRate: status === 'ok' ? 1 : 0, routes: [] });

  it('空列表 → ok', () => {
    expect(worstStatus([])).toBe('ok');
  });
  it('全部 ok → ok', () => {
    expect(worstStatus([mk('youtube', 'ok'), mk('bilibili', 'ok'), mk('websearch', 'ok')])).toBe('ok');
  });
  it('任一 degraded（无 drift）→ degraded', () => {
    expect(worstStatus([mk('youtube', 'ok'), mk('bilibili', 'degraded')])).toBe('degraded');
  });
  it('任一 drift → drift（优先级高于 degraded）', () => {
    expect(worstStatus([mk('youtube', 'degraded'), mk('bilibili', 'drift')])).toBe('drift');
  });
});
