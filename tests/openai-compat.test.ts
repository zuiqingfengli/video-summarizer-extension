import { describe, it, expect, vi } from 'vitest';
import { OpenAICompatProvider } from '../lib/llm/openai-compat';

const cfg = { endpoint: 'https://api.deepseek.com', apiKey: 'k', model: 'deepseek-chat' };

describe('OpenAICompatProvider', () => {
  it('isAvailable requires all fields', async () => {
    expect(await new OpenAICompatProvider(cfg).isAvailable()).toBe(true);
    expect(await new OpenAICompatProvider({ ...cfg, apiKey: '' }).isAvailable()).toBe(false);
  });

  it('posts chat completions and returns content', async () => {
    const fetcher = vi.fn(async (_url: string, _init: any) => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'S' } }] }),
    }));
    const p = new OpenAICompatProvider(cfg, fetcher as any);
    expect(await p.complete({ system: 'sys', user: 'u' })).toBe('S');
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://api.deepseek.com/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer k');
    expect(JSON.parse(init.body).messages).toEqual([{ role: 'system', content: 'sys' }, { role: 'user', content: 'u' }]);
  });

  it('throws LLM_FAILED on non-2xx', async () => {
    const fetcher = vi.fn(async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }));
    await expect(new OpenAICompatProvider(cfg, fetcher as any).complete({ system: '', user: '' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });

  it('throws LLM_FAILED when fetcher rejects (network error)', async () => {
    const fetcher = vi.fn(async () => { throw new Error('conn refused'); });
    await expect(new OpenAICompatProvider(cfg, fetcher as any).complete({ system: '', user: '' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });

  it('throws LLM_FAILED with status when error body is unreadable', async () => {
    const fetcher = vi.fn(async () => ({
      ok: false, status: 502,
      text: async () => { throw new Error('stream broken'); },
    }));
    await expect(new OpenAICompatProvider(cfg, fetcher as any).complete({ system: '', user: '' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED', message: expect.stringContaining('502') });
  });

  it('throws LLM_FAILED when res.json() rejects', async () => {
    const fetcher = vi.fn(async () => ({
      ok: true,
      json: async () => { throw new Error('invalid json'); },
    }));
    await expect(new OpenAICompatProvider(cfg, fetcher as any).complete({ system: '', user: '' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });

  it('throws LLM_FAILED on empty content', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ choices: [] }) }));
    await expect(new OpenAICompatProvider(cfg, fetcher as any).complete({ system: '', user: '' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });

  it('invokes fetcher with undefined this (native fetch requires global this)', async () => {
    // 模拟原生 fetch 的 Illegal invocation：非 undefined 的 this 直接抛
    const fetcher = vi.fn(function (this: any) {
      if (this !== undefined) throw new Error('Illegal invocation');
      return Promise.resolve({ ok: true, json: async () => ({ choices: [{ message: { content: 'S' } }] }) });
    });
    const p = new OpenAICompatProvider(cfg, fetcher as any);
    expect(await p.complete({ system: '', user: '' })).toBe('S');
  });
});
