import { describe, it, expect } from 'vitest';
import { getSettings, saveSettings, endpointOrigin, ensureEndpointPermission, DEFAULT_SETTINGS } from '../lib/settings';
import { fakeStorage } from './fakes';

describe('settings', () => {
  it('returns defaults when empty', async () => {
    const s = await getSettings(fakeStorage() as any);
    expect(s).toEqual(DEFAULT_SETTINGS);
  });
  it('persists and merges partial', async () => {
    const st = fakeStorage() as any;
    await st.set({ settings: { apiKey: 'k1' } }); // 模拟旧版本只存了部分字段
    const s = await getSettings(st);
    expect(s.apiKey).toBe('k1');
    expect(s.providerMode).toBe('auto');
    expect(s.endpoint).toBe('https://api.deepseek.com');
  });
  it('ignores non-object stored value', async () => {
    const st = fakeStorage() as any;
    await st.set({ settings: 'garbage' });
    expect(await getSettings(st)).toEqual(DEFAULT_SETTINGS);
  });
  it('saveSettings round-trips', async () => {
    const st = fakeStorage() as any;
    await saveSettings({ ...DEFAULT_SETTINGS, apiKey: 'k1' }, st);
    expect((await getSettings(st)).apiKey).toBe('k1');
  });
  it('autoSummarize 默认关闭，旧配置存储可合并开启', async () => {
    expect(DEFAULT_SETTINGS.autoSummarize).toBe(false);
    const st = fakeStorage() as any;
    await st.set({ settings: { autoSummarize: true } }); // 旧版本部分字段合并
    expect((await getSettings(st)).autoSummarize).toBe(true);
    await saveSettings({ ...DEFAULT_SETTINGS, autoSummarize: true }, st);
    expect((await getSettings(st)).autoSummarize).toBe(true);
  });
});

describe('endpointOrigin', () => {
  it('extracts origin without path', () => {
    expect(endpointOrigin('https://api.deepseek.com/v1')).toBe('https://api.deepseek.com');
  });
  it('strips port (match patterns disallow ports)', () => {
    expect(endpointOrigin('http://localhost:11434')).toBe('http://localhost');
  });
  it('rejects non-http(s) scheme', () => {
    expect(endpointOrigin('ftp://x.com')).toBeNull();
    expect(endpointOrigin('file:///etc/passwd')).toBeNull();
  });
  it('rejects garbage', () => {
    expect(endpointOrigin('not a url')).toBeNull();
    expect(endpointOrigin('')).toBeNull();
  });
});

describe('ensureEndpointPermission', () => {
  const perms = (contains: boolean, request: boolean) => ({
    contains: async () => contains,
    request: async () => request,
  });
  it('returns true when already granted', async () => {
    expect(await ensureEndpointPermission('https://api.deepseek.com', perms(true, false))).toBe(true);
  });
  it('requests when not granted', async () => {
    expect(await ensureEndpointPermission('https://api.deepseek.com', perms(false, true))).toBe(true);
    expect(await ensureEndpointPermission('https://api.deepseek.com', perms(false, false))).toBe(false);
  });
  it('returns false for invalid endpoint without touching perms', async () => {
    const p = { contains: async () => { throw new Error('should not be called'); }, request: async () => true };
    expect(await ensureEndpointPermission('not a url', p as any)).toBe(false);
  });
  it('returns false when perms api throws', async () => {
    const p = { contains: async () => { throw new Error('invalid match pattern'); }, request: async () => true };
    expect(await ensureEndpointPermission('https://x.com', p as any)).toBe(false);
  });
});
