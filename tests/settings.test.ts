import { describe, it, expect } from 'vitest';
import { getSettings, saveSettings, endpointOrigin, DEFAULT_SETTINGS } from '../lib/settings';
import { fakeStorage } from './fakes';

describe('settings', () => {
  it('returns defaults when empty', async () => {
    const s = await getSettings(fakeStorage() as any);
    expect(s).toEqual(DEFAULT_SETTINGS);
  });
  it('persists and merges partial', async () => {
    const st = fakeStorage() as any;
    await saveSettings({ ...DEFAULT_SETTINGS, apiKey: 'k1', model: 'deepseek-chat' }, st);
    const s = await getSettings(st);
    expect(s.apiKey).toBe('k1');
    expect(s.providerMode).toBe('auto');
  });
  it('endpointOrigin extracts origin', () => {
    expect(endpointOrigin('https://api.deepseek.com/v1')).toBe('https://api.deepseek.com');
    expect(endpointOrigin('not a url')).toBeNull();
  });
});
