import { describe, it, expect, vi } from 'vitest';
import { resolveProvider, providerKeyHint } from '../lib/llm/router';
import type { LLMProvider, Settings } from '../lib/types';
import { DEFAULT_SETTINGS } from '../lib/settings';

const mk = (id: string, avail: boolean): LLMProvider => ({
  id, isAvailable: async () => avail, complete: async () => '',
});
const s = (over: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, ...over });

describe('resolveProvider', () => {
  it('auto picks byok when available', async () => {
    const p = await resolveProvider(s(), { byok: mk('byok', true), nano: mk('nano', true) });
    expect(p.id).toBe('byok');
  });
  it('auto falls back to nano', async () => {
    const p = await resolveProvider(s(), { byok: mk('byok', false), nano: mk('nano', true) });
    expect(p.id).toBe('nano');
  });
  it('explicit nano mode skips byok', async () => {
    const byokAvail = vi.fn(async () => true);
    const p = await resolveProvider(s({ providerMode: 'nano' }), {
      byok: { id: 'byok', isAvailable: byokAvail, complete: async () => '' },
      nano: mk('nano', true),
    });
    expect(p.id).toBe('nano');
    expect(byokAvail).not.toHaveBeenCalled();
  });
  it('explicit nano unavailable throws NO_PROVIDER', async () => {
    await expect(resolveProvider(s({ providerMode: 'nano' }), { byok: mk('byok', true), nano: mk('nano', false) }))
      .rejects.toMatchObject({ code: 'NO_PROVIDER' });
  });
  it('explicit byok mode skips nano', async () => {
    const p = await resolveProvider(s({ providerMode: 'byok' }), { byok: mk('byok', true), nano: mk('nano', true) });
    expect(p.id).toBe('byok');
  });
  it('explicit byok unavailable throws NO_PROVIDER', async () => {
    await expect(resolveProvider(s({ providerMode: 'byok' }), { byok: mk('byok', false), nano: mk('nano', true) }))
      .rejects.toMatchObject({ code: 'NO_PROVIDER' });
  });
  it('throws NO_PROVIDER when nothing available', async () => {
    await expect(resolveProvider(s(), { byok: mk('byok', false), nano: mk('nano', false) }))
      .rejects.toMatchObject({ code: 'NO_PROVIDER' });
  });
  it('probe exception treated as unavailable, auto still falls back', async () => {
    const p = await resolveProvider(s(), {
      byok: { id: 'byok', isAvailable: async () => { throw new Error('boom'); }, complete: async () => '' },
      nano: mk('nano', true),
    });
    expect(p.id).toBe('nano');
  });
});

describe('providerKeyHint', () => {
  it('byok 身份含 endpoint 域名——不同服务商同名模型不共享缓存', () => {
    const a = providerKeyHint(s({ apiKey: 'k', endpoint: 'https://api.deepseek.com', model: 'm' }));
    const b = providerKeyHint(s({ apiKey: 'k', endpoint: 'https://api.openai.com', model: 'm' }));
    expect(a.provider).toBe('byok@api.deepseek.com');
    expect(b.provider).toBe('byok@api.openai.com');
    expect(a.provider).not.toBe(b.provider);
    // 缓存键用 ':' 分隔——provider 段不能含冒号，否则 history parseKey 错位
    expect(a.provider).not.toContain(':');
  });

  it('缺 apiKey → nano 身份；非法 endpoint 兜底不炸', () => {
    expect(providerKeyHint(s({ apiKey: '' }))).toEqual({ provider: 'nano', model: 'nano' });
    const h = providerKeyHint(s({ apiKey: 'k', endpoint: 'not a url', model: 'm' }));
    expect(h.provider).not.toContain(':');
    expect(h.model).toBe('m');
  });
});
