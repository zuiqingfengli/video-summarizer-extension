import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GeminiNanoProvider, nanoAvailability, nanoComplete, nanoStream, createOffscreenSender } from '../lib/llm/gemini-nano';
import { VideoSummaryError } from '../lib/types';

describe('nano core (injected LM)', () => {
  it('unavailable when API missing', async () => {
    expect(await nanoAvailability(undefined)).toBe('unavailable');
  });
  it('passes through availability', async () => {
    const LM = { availability: async () => 'readily' };
    expect(await nanoAvailability(LM)).toBe('readily');
  });
  it('falls back to legacy capabilities() when availability() absent', async () => {
    // 旧版 ai.languageModel：capabilities() → { available }
    const LM = { capabilities: async () => ({ available: 'after-download' }) };
    expect(await nanoAvailability(LM)).toBe('after-download');
  });
  it('unavailable when availability() throws', async () => {
    const LM = { availability: async () => { throw new Error('denied'); } };
    expect(await nanoAvailability(LM)).toBe('unavailable');
  });
  it('complete creates session, prompts, destroys', async () => {
    const session = { prompt: vi.fn(async () => 'ANS'), destroy: vi.fn() };
    const LM = { create: vi.fn(async () => session), availability: async () => 'readily' };
    const out = await nanoComplete(LM, { system: 'S', user: 'U' });
    expect(out).toBe('ANS');
    expect(LM.create).toHaveBeenCalledWith({ initialPrompts: [{ role: 'system', content: 'S' }] });
    expect(session.prompt).toHaveBeenCalledWith('U');
    expect(session.destroy).toHaveBeenCalled();
  });
  it('complete uses legacy systemPrompt option when availability() absent', async () => {
    // 旧版 ai.languageModel.create 只认 { systemPrompt }，不认 initialPrompts
    const session = { prompt: vi.fn(async () => 'ANS'), destroy: vi.fn() };
    const LM = { create: vi.fn(async () => session) };
    await nanoComplete(LM, { system: 'S', user: 'U' });
    expect(LM.create).toHaveBeenCalledWith({ systemPrompt: 'S' });
  });
  it('complete destroys session even when prompt rejects', async () => {
    const session = { prompt: vi.fn(async () => { throw new Error('boom'); }), destroy: vi.fn() };
    const LM = { create: vi.fn(async () => session), availability: async () => 'readily' };
    await expect(nanoComplete(LM, { system: 'S', user: 'U' })).rejects.toThrow('boom');
    expect(session.destroy).toHaveBeenCalled();
  });
  it('complete throws LLM_FAILED when LM missing', async () => {
    await expect(nanoComplete(undefined, { system: 'S', user: 'U' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });
});

// 注入的 offscreen 通信器：send(kind, prompt?) → any
type Sender = (k: string, p?: any) => Promise<any>;
const mk = (impl: (k: string, p?: any) => any) =>
  new GeminiNanoProvider(vi.fn(async (k: string, p?: any) => impl(k, p)) as Sender);

describe('GeminiNanoProvider (injected sender)', () => {
  it('isAvailable true for usable statuses', async () => {
    for (const status of ['available', 'readily', 'downloadable', 'downloading', 'after-download']) {
      expect(await mk(() => ({ status })).isAvailable()).toBe(true);
    }
  });
  it('isAvailable false for unusable/unknown status', async () => {
    expect(await mk(() => ({ status: 'unavailable' })).isAvailable()).toBe(false);
    expect(await mk(() => ({ status: 'no' })).isAvailable()).toBe(false);
    expect(await mk(() => ({})).isAvailable()).toBe(false);
  });
  it('isAvailable false when messaging throws (e.g. no offscreen support)', async () => {
    const p = new GeminiNanoProvider(vi.fn(async () => { throw new Error('no'); }) as Sender);
    expect(await p.isAvailable()).toBe(false);
  });
  it('complete returns text and sends kind=complete with prompt', async () => {
    const send = vi.fn(async () => ({ ok: true, text: 'R' }));
    const out = await new GeminiNanoProvider(send).complete({ system: 'sys', user: 'usr' });
    expect(out).toBe('R');
    expect(send).toHaveBeenCalledWith('complete', { system: 'sys', user: 'usr' }, undefined);
  });
  it('complete throws LLM_FAILED on error response or empty text', async () => {
    await expect(mk(() => ({ ok: false, error: 'busy' })).complete({ system: 's', user: 'u' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
    await expect(mk(() => ({ ok: true, text: '' })).complete({ system: 's', user: 'u' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });
  it('complete wraps channel exceptions as LLM_FAILED', async () => {
    const p = new GeminiNanoProvider(vi.fn(async () => { throw new Error('port closed'); }) as Sender);
    await expect(p.complete({ system: 's', user: 'u' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED' });
  });
});

describe('nanoComplete session cleanup', () => {
  it('awaits destroy and swallows its rejection', async () => {
    let destroyed = false;
    const session = {
      prompt: vi.fn(async () => 'ANS'),
      destroy: vi.fn(async () => { destroyed = true; throw new Error('nope'); }),
    };
    const LM = { create: vi.fn(async () => session), availability: async () => 'readily' };
    expect(await nanoComplete(LM, { system: 'S', user: 'U' })).toBe('ANS');
    expect(destroyed).toBe(true); // destroy 被 await 且拒绝被吞掉，不影响主结果
  });
  it('does not mask prompt error when session is null', async () => {
    const LM = { create: vi.fn(async () => null), availability: async () => 'readily' };
    await expect(nanoComplete(LM, { system: 'S', user: 'U' })).rejects.toThrow();
  });
});

// 延用 sender 注入模式，但走真实 createOffscreenSender（注入 sendMessage/closeDocument/时序参数）
describe('createOffscreenSender', () => {
  const connErr = () => new Error('Could not establish connection. Receiving end does not exist.');
  let savedChrome: any;
  beforeEach(() => { savedChrome = (globalThis as any).chrome; (globalThis as any).chrome = {}; });
  afterEach(() => { (globalThis as any).chrome = savedChrome; });

  it('retries connection errors then succeeds (createDocument resolve ≠ listener ready)', async () => {
    const sendMessage = vi.fn()
      .mockRejectedValueOnce(connErr())
      .mockRejectedValueOnce(connErr())
      .mockResolvedValueOnce({ ok: true, text: 'R' });
    const send = createOffscreenSender({ sendMessage, retryDelays: [1, 1, 1] });
    expect(await send('complete', { system: 's', user: 'u' })).toEqual({ ok: true, text: 'R' });
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });
  it('gives up after exhausting retryDelays', async () => {
    const sendMessage = vi.fn().mockRejectedValue(connErr());
    const send = createOffscreenSender({ sendMessage, retryDelays: [1, 1] });
    await expect(send('availability')).rejects.toThrow('Receiving end does not exist');
    expect(sendMessage).toHaveBeenCalledTimes(3); // 初次 + 2 次重试
  });
  it('retries channel-closed errors (offscreen 被杀/空闲回收)', async () => {
    const closed = () => new Error(
      'A listener indicated an asynchronous response by returning true, '
      + 'but the message channel closed before a response was received');
    const sendMessage = vi.fn()
      .mockRejectedValueOnce(closed())
      .mockResolvedValueOnce({ ok: true });
    const send = createOffscreenSender({ sendMessage, retryDelays: [1] });
    expect(await send('transcribe', { b64: 'x' })).toEqual({ ok: true });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
  it('does not retry business errors', async () => {
    const sendMessage = vi.fn().mockRejectedValue(new Error('quota exceeded'));
    const send = createOffscreenSender({ sendMessage, retryDelays: [1, 1, 1] });
    await expect(send('availability')).rejects.toThrow('quota exceeded');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
  it('times out a hung send → LLM_FAILED + best-effort closeDocument', async () => {
    const sendMessage = vi.fn(() => new Promise(() => {})); // 永不 resolve，模拟 prompt() 挂死
    const closeDocument = vi.fn(async () => {});
    const send = createOffscreenSender({ sendMessage, closeDocument, timeoutMs: 10 });
    await expect(send('complete', { system: 's', user: 'u' }))
      .rejects.toMatchObject({ code: 'LLM_FAILED', message: 'Nano 调用超时' });
    expect(closeDocument).toHaveBeenCalledTimes(1); // 卡死文档被复位
  });
  it('sender.close() delegates to closeDocument and swallows its failure', async () => {
    const closeDocument = vi.fn(async () => { throw new Error('cannot close'); });
    const send = createOffscreenSender({ sendMessage: vi.fn(), closeDocument });
    await expect(send.close?.()).resolves.toBeUndefined();
    expect(closeDocument).toHaveBeenCalled();
  });
  it("isAvailable=false on 'unavailable' status triggers closeDocument (idle cleanup)", async () => {
    const sendMessage = vi.fn(async () => ({ status: 'unavailable' }));
    const closeDocument = vi.fn(async () => {});
    const p = new GeminiNanoProvider(createOffscreenSender({ sendMessage, closeDocument }));
    expect(await p.isAvailable()).toBe(false);
    expect(closeDocument).toHaveBeenCalledTimes(1);
  });
});

describe('GeminiNanoProvider error-code restore & cleanup', () => {
  it('complete restores VideoSummaryError code from response', async () => {
    await expect(mk(() => ({ ok: false, error: 'login first', code: 'NEED_LOGIN' }))
      .complete({ system: 's', user: 'u' })).rejects.toMatchObject({ code: 'NEED_LOGIN' });
  });
  it('complete falls back to LLM_FAILED for missing/unknown code', async () => {
    await expect(mk(() => ({ ok: false, error: 'x', code: 'NOT_A_CODE' }))
      .complete({ system: 's', user: 'u' })).rejects.toMatchObject({ code: 'LLM_FAILED' });
  });
  it('isAvailable closes doc when send throws', async () => {
    const close = vi.fn(async () => {});
    const send = Object.assign(vi.fn(async () => { throw new Error('no'); }), { close });
    expect(await new GeminiNanoProvider(send as Sender).isAvailable()).toBe(false);
    expect(close).toHaveBeenCalled();
  });
  it('isAvailable keeps doc open on usable status', async () => {
    const close = vi.fn(async () => {});
    const send = Object.assign(vi.fn(async () => ({ status: 'available' })), { close });
    expect(await new GeminiNanoProvider(send as Sender).isAvailable()).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });
  it('complete rethrows VideoSummaryError from sender without rewrapping (timeout path)', async () => {
    const err = new VideoSummaryError('LLM_FAILED', 'Nano 调用超时');
    const p = new GeminiNanoProvider(vi.fn(async () => { throw err; }) as Sender);
    await expect(p.complete({ system: 's', user: 'u' })).rejects.toBe(err); // 同一实例，不包装
  });
});

describe('nanoStream (injected LM)', () => {
  const fakeLM = (session: any) => ({ create: vi.fn(async () => session), availability: async () => 'readily' });

  it('增量语义：逐 chunk 上抛 delta，返回拼接全文', async () => {
    const chunks = (async function* () { yield 'He'; yield 'llo'; yield ' world'; })();
    const session = { promptStreaming: vi.fn(() => chunks), destroy: vi.fn() };
    const deltas: string[] = [];
    const out = await nanoStream(fakeLM(session), { system: 'S', user: 'U' }, d => deltas.push(d));
    expect(out).toBe('Hello world');
    expect(deltas).toEqual(['He', 'llo', ' world']);
    expect(session.destroy).toHaveBeenCalled();
  });

  it('累计前缀语义：按前缀剥离重复部分（Chrome 版本间语义不定）', async () => {
    const chunks = (async function* () { yield 'He'; yield 'Hello'; yield 'Hello!'; })();
    const session = { promptStreaming: vi.fn(() => chunks), destroy: vi.fn() };
    const deltas: string[] = [];
    const out = await nanoStream(fakeLM(session), { system: 'S', user: 'U' }, d => deltas.push(d));
    expect(out).toBe('Hello!');
    expect(deltas).toEqual(['He', 'llo', '!']);
  });

  it('无 promptStreaming 的老 API → 退化一次性 prompt，整段单次上抛', async () => {
    const session = { prompt: vi.fn(async () => 'FULL'), destroy: vi.fn() }; // 无 promptStreaming
    const deltas: string[] = [];
    const out = await nanoStream(fakeLM(session), { system: 'S', user: 'U' }, d => deltas.push(d));
    expect(out).toBe('FULL');
    expect(deltas).toEqual(['FULL']);
    expect(session.prompt).toHaveBeenCalledWith('U');
  });

  it('流中途抛错 → session 仍销毁', async () => {
    const chunks = (async function* () { yield 'a'; throw new Error('gen died'); })();
    const session = { promptStreaming: vi.fn(() => chunks), destroy: vi.fn() };
    await expect(nanoStream(fakeLM(session), { system: 'S', user: 'U' }, () => {})).rejects.toThrow('gen died');
    expect(session.destroy).toHaveBeenCalled();
  });
});

describe('GeminiNanoProvider.stream', () => {
  it('send kind=stream，onDelta 第三参透传，返回 res.text', async () => {
    const send = vi.fn(async (_k: string, _p: any, onDelta?: (t: string) => void) => {
      onDelta?.('a'); onDelta?.('b');
      return { ok: true, text: 'ab' };
    });
    const deltas: string[] = [];
    const out = await new GeminiNanoProvider(send as any).stream({ system: 's', user: 'u' }, d => deltas.push(d));
    expect(out).toBe('ab');
    expect(deltas).toEqual(['a', 'b']);
    expect(send).toHaveBeenCalledWith('stream', { system: 's', user: 'u' }, expect.any(Function));
  });

  it('offscreen 错误载荷 → 还原 VideoSummaryError.code', async () => {
    const send = vi.fn(async () => ({ ok: false, error: 'quota', code: 'FETCH_FAILED' }));
    await expect(new GeminiNanoProvider(send as any).stream({ system: 's', user: 'u' }, () => {}))
      .rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });
});

describe('createOffscreenSender stream (injected port)', () => {
  let savedChrome: any;
  beforeEach(() => { savedChrome = (globalThis as any).chrome; (globalThis as any).chrome = {}; });
  afterEach(() => { (globalThis as any).chrome = savedChrome; });

  const fakePort = () => {
    const l: { msg?: (ev: any) => void; dc?: () => void } = {};
    return {
      l,
      onMessage: { addListener: (cb: any) => { l.msg = cb; } },
      onDisconnect: { addListener: (cb: any) => { l.dc = cb; } },
      postMessage: vi.fn(),
      disconnect: vi.fn(),
    };
  };

  it('port 上行 delta/result：delta 逐帧回调，result 帧 resolve', async () => {
    const port = fakePort();
    const connect = vi.fn(() => port);
    const send = createOffscreenSender({ connect } as any);
    const deltas: string[] = [];
    const p = send('stream', { system: 's', user: 'u' }, d => deltas.push(d));
    await new Promise(r => setTimeout(r, 0)); // 让 ensureDocument→connect→listener 链跑完
    port.l.msg?.({ type: 'delta', delta: 'x' });
    port.l.msg?.({ type: 'result', res: { ok: true, text: 'xyz' } });
    expect(await p).toEqual({ ok: true, text: 'xyz' });
    expect(deltas).toEqual(['x']);
    expect(port.postMessage).toHaveBeenCalledWith({ target: 'nano-offscreen', kind: 'stream', prompt: { system: 's', user: 'u' } });
    expect(port.disconnect).toHaveBeenCalled();
  });

  it('首帧前断开 → 连接类错误可重试（重建 port）', async () => {
    const ports = [fakePort(), fakePort()];
    const connect = vi.fn()
      .mockReturnValueOnce(ports[0])
      .mockReturnValueOnce(ports[1]);
    const send = createOffscreenSender({ connect, retryDelays: [1] } as any);
    const deltas: string[] = [];
    const p = send('stream', { system: 's', user: 'u' }, d => deltas.push(d));
    await new Promise(r => setTimeout(r, 0));
    ports[0].l.dc?.(); // 首帧前断 → 重试
    await new Promise(r => setTimeout(r, 5)); // 等 retry delay
    ports[1].l.msg?.({ type: 'result', res: { ok: true, text: 'R' } });
    expect(await p).toEqual({ ok: true, text: 'R' });
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('收过 delta 后断开 → 不重试（防止增量重放）', async () => {
    const port = fakePort();
    const connect = vi.fn(() => port);
    const send = createOffscreenSender({ connect, retryDelays: [1, 1, 1] } as any);
    const p = send('stream', { system: 's', user: 'u' }, () => {});
    await new Promise(r => setTimeout(r, 0));
    port.l.msg?.({ type: 'delta', delta: 'x' });
    port.l.dc?.();
    await expect(p).rejects.toThrow('disconnected');
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
