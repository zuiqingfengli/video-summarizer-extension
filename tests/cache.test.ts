import { describe, it, expect } from 'vitest';
import { cacheKey, getCached, setCached } from '../lib/cache';
import { fakeStorage } from './fakes';

const sum = { tldr: 't', keyPoints: ['a'], chapters: [] };

describe('cache', () => {
  it('builds stable key including model', () => {
    expect(cacheKey({ source: 'youtube', videoId: 'x', provider: 'byok', model: 'deepseek-chat', lang: 'zh' }))
      .toBe('sum:youtube:x:byok:deepseek-chat:zh');
  });
  it('different model → different key', () => {
    const a = cacheKey({ source: 'youtube', videoId: 'x', provider: 'byok', model: 'm1', lang: 'zh' });
    const b = cacheKey({ source: 'youtube', videoId: 'x', provider: 'byok', model: 'm2', lang: 'zh' });
    expect(a).not.toBe(b);
  });
  it('salt 附在 lang 段尾部以 ~ 分隔（不引入新冒号段——history 解析按首尾锚定）', () => {
    expect(cacheKey({ source: 'youtube', videoId: 'x', provider: 'byok', model: 'm', lang: 'zh', salt: 'en-p1a2b3c4' }))
      .toBe('sum:youtube:x:byok:m:zh~en-p1a2b3c4');
    // 无 salt 键形与旧版完全一致——存量缓存不受影响
    expect(cacheKey({ source: 'youtube', videoId: 'x', provider: 'byok', model: 'm', lang: 'zh' }))
      .toBe('sum:youtube:x:byok:m:zh');
  });
  it('round-trips summary', async () => {
    const st = fakeStorage() as any;
    await setCached('k1', sum, st);
    expect(await getCached('k1', st)).toMatchObject(sum);
    expect(await getCached('missing', st)).toBeNull();
  });

  it('expired entry → null + removed', async () => {
    const st = fakeStorage() as any;
    st._data['sum:old'] = { ...sum, _cachedAt: Date.now() - 31 * 24 * 3600e3 };
    expect(await getCached('sum:old', st)).toBeNull();
    expect(st._data['sum:old']).toBeUndefined();
  });

  it('fresh entry survives TTL check', async () => {
    const st = fakeStorage() as any;
    st._data['sum:new'] = { ...sum, _cachedAt: Date.now() - 29 * 24 * 3600e3 };
    expect(await getCached('sum:new', st)).toMatchObject(sum);
  });

  it('evicts stale entries on write', async () => {
    const st = fakeStorage() as any;
    st._data['sum:stale'] = { ...sum, _cachedAt: Date.now() - 40 * 24 * 3600e3 };
    st._data['mm:stale'] = { ...sum, _cachedAt: Date.now() - 40 * 24 * 3600e3 };
    st._data['sum:fresh'] = { ...sum, _cachedAt: Date.now() };
    await setCached('sum:k', sum, st);
    await new Promise(r => setTimeout(r, 0)); // evict 是异步的
    expect(st._data['sum:stale']).toBeUndefined();
    expect(st._data['mm:stale']).toBeUndefined();
    expect(st._data['sum:fresh']).toBeTruthy();
    expect(st._data['sum:k']).toBeTruthy();
  });

  it('evicts oldest when over MAX_ENTRIES, keeps settings keys', async () => {
    const st = fakeStorage() as any;
    st._data.settings = { providerMode: 'byok' }; // 非缓存键不可动
    for (let i = 0; i < 205; i++) {
      st._data[`sum:v${i}`] = { ...sum, _cachedAt: Date.now() - 205 + i }; // v0 最旧，均未过期
    }
    await setCached('sum:new', sum, st);
    await new Promise(r => setTimeout(r, 0));
    const keys = Object.keys(st._data).filter(k => k.startsWith('sum:'));
    expect(keys.length).toBe(200);
    expect(st._data['sum:v0']).toBeUndefined(); // 最旧的被淘汰
    expect(st._data['sum:v5']).toBeUndefined();
    expect(st._data['sum:v6']).toBeTruthy();
    expect(st._data['sum:new']).toBeTruthy();
    expect(st._data.settings).toEqual({ providerMode: 'byok' });
  });

  it('evict 节流：短时间内连续写入只扫描一次全表', async () => {
    const st = fakeStorage() as any;
    let scans = 0;
    const origGet = st.get;
    st.get = async (k: any) => { if (k === null) scans++; return origGet(k); };
    await setCached('sum:a', sum, st);
    await setCached('sum:b', sum, st);
    await setCached('sum:c', sum, st);
    await new Promise(r => setTimeout(r, 0));
    expect(scans).toBe(1); // 只有首次写入触发 evict 扫描
  });

  it('qa: 键是用户数据不参与驱逐——即使它最旧', async () => {
    const st = fakeStorage() as any;
    st._data['qa:youtube:v1'] = { entries: [{ q: 'q', a: 'a', t: 1 }], _cachedAt: Date.now() - 1000 }; // 全场最旧
    for (let i = 0; i < 205; i++) {
      st._data[`sum:v${i}`] = { ...sum, _cachedAt: Date.now() - 205 + i };
    }
    await setCached('sum:new', sum, st);
    await new Promise(r => setTimeout(r, 0));
    expect(st._data['qa:youtube:v1']).toBeTruthy(); // 问答历史存活
    expect(Object.keys(st._data).filter(k => k.startsWith('sum:'))).toHaveLength(200);
  });
});
