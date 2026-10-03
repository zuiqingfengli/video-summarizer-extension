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
  it('round-trips summary', async () => {
    const st = fakeStorage() as any;
    await setCached('k1', sum, st);
    expect(await getCached('k1', st)).toMatchObject(sum);
    expect(await getCached('missing', st)).toBeNull();
  });
});
