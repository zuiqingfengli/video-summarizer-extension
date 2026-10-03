import { describe, it, expect, vi } from 'vitest';
import { resolveProvider } from '../lib/llm/router';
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
