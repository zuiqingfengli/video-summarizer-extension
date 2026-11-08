import { describe, it, expect } from 'vitest';
import { fakeStorage } from './fakes';
import {
  normalizeClients,
  orderClients,
  loadYtClients,
  loadLastGoodClient,
  recordLastGoodClient,
  DEFAULT_YT_CLIENTS,
  YT_CLIENTS_KEY,
  YT_LASTGOOD_KEY,
  MAX_YT_CLIENTS,
} from '../lib/platform-config';

describe('normalizeClients', () => {
  it('合法清单被归一化，缺字段项被丢弃', () => {
    const out = normalizeClients([
      { tag: 'a', name: 'ANDROID', ver: '1', id: '3', extra: { x: 1 } },
      { tag: 'b', name: '', ver: '1', id: '5' }, // name 空 → 丢
      { tag: 'c', ver: '1', id: '2' }, // 缺 name → 丢
      'junk',
    ]);
    expect(out).toEqual([{ tag: 'a', name: 'ANDROID', ver: '1', id: '3', extra: { x: 1 } }]);
  });
  it('非数组 / 全非法 → null；超长截断到 MAX', () => {
    expect(normalizeClients('x')).toBeNull();
    expect(normalizeClients([])).toBeNull();
    const many = Array.from({ length: MAX_YT_CLIENTS + 5 }, (_, i) => ({ tag: `t${i}`, name: 'N', ver: '1', id: '3' }));
    expect(normalizeClients(many)?.length).toBe(MAX_YT_CLIENTS);
  });
  it('extra 非对象 → 归一为空对象', () => {
    const out = normalizeClients([{ tag: 'a', name: 'N', ver: '1', id: '3', extra: [1, 2] }]);
    expect(out?.[0].extra).toEqual({});
  });
});

describe('loadYtClients', () => {
  it('无覆盖 → 默认清单', async () => {
    expect(await loadYtClients(fakeStorage() as any)).toEqual(DEFAULT_YT_CLIENTS);
  });
  it('合法覆盖生效；非法覆盖回退默认', async () => {
    const s = fakeStorage();
    s._data[YT_CLIENTS_KEY] = [{ tag: 'z', name: 'ANDROID', ver: '9', id: '3', extra: {} }];
    expect((await loadYtClients(s as any))[0].tag).toBe('z');
    const bad = fakeStorage();
    bad._data[YT_CLIENTS_KEY] = 'not-array';
    expect(await loadYtClients(bad as any)).toEqual(DEFAULT_YT_CLIENTS);
  });
});

describe('orderClients', () => {
  it('lastGood 提到最前，其余顺序不变', () => {
    const ordered = orderClients(DEFAULT_YT_CLIENTS, 'mweb');
    expect(ordered.map((x) => x.tag)).toEqual(['mweb', 'droid', 'ios']);
  });
  it('lastGood 不存在 / 空 / 已在首位 → 原顺序', () => {
    expect(orderClients(DEFAULT_YT_CLIENTS, 'nope')).toEqual(DEFAULT_YT_CLIENTS);
    expect(orderClients(DEFAULT_YT_CLIENTS, null)).toEqual(DEFAULT_YT_CLIENTS);
    expect(orderClients(DEFAULT_YT_CLIENTS, 'droid')).toEqual(DEFAULT_YT_CLIENTS);
  });
});

describe('lastGood 往返', () => {
  it('record → load 读回；空 storage → null', async () => {
    const s = fakeStorage();
    expect(await loadLastGoodClient(s as any)).toBeNull();
    await recordLastGoodClient(s as any, 'ios');
    expect(await loadLastGoodClient(s as any)).toBe('ios');
    expect(s._data[YT_LASTGOOD_KEY]).toBe('ios');
  });
});
