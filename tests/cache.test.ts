import { describe, it, expect } from 'vitest';
import { cacheKey, getCached, setCached } from '../lib/cache';
import { fakeStorage } from './fakes';

const sum = { tldr: 't', keyPoints: ['a'], chapters: [] };

describe('cache', () => {
  it('builds stable key', () => {
    expect(cacheKey({ source: 'youtube', videoId: 'x', provider: 'byok', lang: 'zh' }))
      .toBe('sum:youtube:x:byok:zh');
  });
  it('round-trips summary', async () => {
    const st = fakeStorage() as any;
    await setCached('k1', sum, st);
    expect(await getCached('k1', st)).toMatchObject(sum);
    expect(await getCached('missing', st)).toBeNull();
  });
});
