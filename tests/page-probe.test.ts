import { it, expect } from 'vitest';
import { buildProbeSource, makeProbeNonce, PROBE_NAMES } from '../lib/page-probe';

it('probe source posts back evaluated expr', () => {
  const src = buildProbeSource('youtubePlayerResponse', 'nonce123');
  expect(src).toContain('nonce123');
  expect(src).toContain('postMessage');
  expect(src).toContain('ytInitialPlayerResponse');
});

it('nonce 非空且每次不同（高熵防伪造回声）', () => {
  const a = makeProbeNonce();
  const b = makeProbeNonce();
  expect(a.length).toBeGreaterThan(0);
  expect(a).not.toBe(b);
});

it('每个命名探针都产出含 nonce 与 postMessage 的源码', () => {
  for (const name of PROBE_NAMES) {
    const src = buildProbeSource(name, 'n0nce');
    expect(src).toContain('n0nce');
    expect(src).toContain('postMessage');
  }
});

it('拒绝未知探针名——调用方无法注入任意表达式', () => {
  expect(() => buildProbeSource('window.__evil__' as never, 'x')).toThrow();
});
