import { describe, it, expect, vi } from 'vitest';
import { embedTexts, embedTextsBatched } from '../lib/llm/embeddings';

describe('embedTexts', () => {
  it('posts to /embeddings with model+input and parses vectors', async () => {
    let captured: any;
    const fetchImpl = vi.fn(async (url: string, init: any) => {
      captured = { url, init };
      return {
        ok: true, status: 200,
        json: async () => ({ data: [{ embedding: [1, 2, 3] }, { embedding: [4, 5, 6] }] }),
        text: async () => '',
      };
    }) as any;
    const out = await embedTexts(['a', 'b'], {
      endpoint: 'https://api.siliconflow.cn/v1/', apiKey: 'k', model: 'BAAI/bge-m3', fetchImpl,
    });
    expect(out).toEqual([[1, 2, 3], [4, 5, 6]]);
    expect(captured.url).toBe('https://api.siliconflow.cn/v1/embeddings');
    expect(captured.init.headers.authorization).toBe('Bearer k');
    const body = JSON.parse(captured.init.body);
    expect(body.model).toBe('BAAI/bge-m3');
    expect(body.input).toEqual(['a', 'b']);
  });

  it('throws on non-ok response (status + body slice)', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 401, text: async () => 'unauthorized', json: async () => ({}) })) as any;
    await expect(embedTexts(['a'], { endpoint: 'https://x/v1', apiKey: '', model: 'm', fetchImpl }))
      .rejects.toThrow(/401/);
  });

  it('throws when response count mismatches input', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ embedding: [1] }] }), text: async () => '' })) as any;
    await expect(embedTexts(['a', 'b'], { endpoint: 'https://x/v1', apiKey: '', model: 'm', fetchImpl }))
      .rejects.toThrow(/格式异常/);
  });

  it('empty input returns [] without calling fetch', async () => {
    const fetchImpl = vi.fn() as any;
    expect(await embedTexts([], { endpoint: 'https://x/v1', apiKey: '', model: 'm', fetchImpl })).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('embedTextsBatched', () => {
  it('splits into batches of the given size', async () => {
    const calls: number[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: any) => {
      const arr = JSON.parse(init.body).input as string[];
      calls.push(arr.length);
      return { ok: true, status: 200, json: async () => ({ data: arr.map((_s, i) => ({ embedding: [i] })) }), text: async () => '' };
    }) as any;
    const out = await embedTextsBatched(['a', 'b', 'c', 'd', 'e'], { endpoint: 'https://x/v1', apiKey: '', model: 'm', fetchImpl }, 2);
    expect(out.length).toBe(5);
    expect(calls).toEqual([2, 2, 1]);
  });
});
