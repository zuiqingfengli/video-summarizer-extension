import { describe, it, expect, vi } from 'vitest';
import { GeminiNanoProvider, nanoAvailability, nanoComplete } from '../lib/llm/gemini-nano';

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
    expect(send).toHaveBeenCalledWith('complete', { system: 'sys', user: 'usr' });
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
