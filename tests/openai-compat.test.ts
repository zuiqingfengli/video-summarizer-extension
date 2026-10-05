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

  it('stream: 解析 SSE 增量，onDelta 逐帧回调并返回完整文本', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"He"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n',
      'data: {"choices":[{"delta":{}}]}\n\n', // 无 content 跳过
      'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const fetcher = vi.fn(async (_u: string, init: any) => {
      expect(JSON.parse(init.body).stream).toBe(true); // 请求体带 stream:true
      return new Response(sse, { status: 200 });
    });
    const p = new OpenAICompatProvider(cfg, fetcher as any);
    const deltas: string[] = [];
    const out = await p.stream!({ system: 's', user: 'u' }, d => deltas.push(d));
    expect(out).toBe('Hello world');
    expect(deltas).toEqual(['He', 'llo', ' world']);
  });

  it('stream: 半行 JSON 容错跳过，不中断读取', async () => {
    const sse = 'data: {"choices":[{"delta":{"content":"a"}}\n\n' // 故意截断
      + 'data: {"choices":[{"delta":{"content":"b"}}]}\n\n'
      + 'data: [DONE]\n\n';
    const fetcher = vi.fn(async () => new Response(sse, { status: 200 }));
    const p = new OpenAICompatProvider(cfg, fetcher as any);
    expect(await p.stream!({ system: '', user: '' }, () => {})).toBe('b');
  });

  it('stream: CRLF 行尾的 SSE 也能切分事件', async () => {
    // 部分网关/代理发 \r\n\r\n——只认 \n\n 会永不切分假死
    const sse = 'data: {"choices":[{"delta":{"content":"Hi"}}]}\r\n\r\n'
      + 'data: {"choices":[{"delta":{"content":"!"}}]}\r\n\r\n'
      + 'data: [DONE]\r\n\r\n';
    const fetcher = vi.fn(async () => new Response(sse, { status: 200 }));
    const p = new OpenAICompatProvider(cfg, fetcher as any);
    const deltas: string[] = [];
    const out = await p.stream!({ system: '', user: '' }, d => deltas.push(d));
    expect(out).toBe('Hi!');
    expect(deltas).toEqual(['Hi', '!']);
  });

  it('stream: 流尾未以空行结尾的尾事件不丢', async () => {
    const sse = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n'
      + 'data: {"choices":[{"delta":{"content":"b"}}]}'; // 无结尾空行
    const fetcher = vi.fn(async () => new Response(sse, { status: 200 }));
    const p = new OpenAICompatProvider(cfg, fetcher as any);
    expect(await p.stream!({ system: '', user: '' }, () => {})).toBe('ab');
  });

  it('stream: 非 2xx → LLM_FAILED', async () => {
    const fetcher = vi.fn(async () => new Response('bad', { status: 500 }));
    await expect(new OpenAICompatProvider(cfg, fetcher as any).stream!({ system: '', user: '' }, () => {}))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });

  it('stream: 无增量产出 → LLM_FAILED 空结果', async () => {
    const fetcher = vi.fn(async () => new Response('data: [DONE]\n\n', { status: 200 }));
    await expect(new OpenAICompatProvider(cfg, fetcher as any).stream!({ system: '', user: '' }, () => {}))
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
