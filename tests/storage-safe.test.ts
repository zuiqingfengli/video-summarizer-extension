import { describe, it, expect } from 'vitest';
import { isQuotaError, reclaimStorage, safeSet } from '../lib/storage-safe';
import { fakeStorage } from './fakes';

function quotaErr(): Error {
  const e = new Error('QUOTA_BYTES quota exceeded') as Error & { name: string };
  e.name = 'QuotaExceededError';
  return e;
}

describe('isQuotaError', () => {
  it('识别 QuotaExceededError 与 quota 文案', () => {
    expect(isQuotaError(quotaErr())).toBe(true);
    expect(isQuotaError(new Error('QUOTA_BYTES_PER_ITEM quota exceeded'))).toBe(true);
  });
  it('普通错误不是配额错误', () => {
    expect(isQuotaError(new Error('boom'))).toBe(false);
    expect(isQuotaError(undefined)).toBe(false);
  });
});

describe('reclaimStorage', () => {
  it('只回收 sum/mm/tr，按最旧删除，保留 qa 与 settings', async () => {
    const st = fakeStorage() as any;
    st._data['sum:a'] = { _cachedAt: 1 };
    st._data['tr:b'] = { _cachedAt: 2 };
    st._data['mm:c'] = { _cachedAt: 3 };
    st._data['qa:d'] = { _cachedAt: 0 }; // 最旧但属用户数据，不回收
    st._data.settings = { x: 1 };
    const n = await reclaimStorage(st, 0.5);
    expect(n).toBe(2);
    expect(st._data['sum:a']).toBeUndefined();
    expect(st._data['tr:b']).toBeUndefined();
    expect(st._data['mm:c']).toBeTruthy();
    expect(st._data['qa:d']).toBeTruthy();
    expect(st._data.settings).toBeTruthy();
  });
});

describe('safeSet', () => {
  it('正常写入返回 true', async () => {
    const st = fakeStorage() as any;
    expect(await safeSet(st, { k: 1 })).toBe(true);
    expect(st._data.k).toBe(1);
  });
  it('配额错误 → 回收后重试成功', async () => {
    const st = fakeStorage() as any;
    st._data['sum:old'] = { _cachedAt: 1 };
    const realSet = st.set;
    let first = true;
    st.set = async (obj: any) => {
      if (first) { first = false; throw quotaErr(); }
      return realSet(obj);
    };
    expect(await safeSet(st, { 'sum:new': { _cachedAt: 2 } })).toBe(true);
    expect(st._data['sum:old']).toBeUndefined(); // 被回收腾位
    expect(st._data['sum:new']).toBeTruthy();
  });
  it('非配额错误 → 返回 false 且不上抛', async () => {
    const st = fakeStorage() as any;
    st.set = async () => { throw new Error('boom'); };
    expect(await safeSet(st, { k: 1 })).toBe(false);
  });
});
