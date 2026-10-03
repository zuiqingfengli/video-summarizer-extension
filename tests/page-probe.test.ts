import { describe, it, expect } from 'vitest';
import { buildProbeSource } from '../lib/page-probe';

it('probe source posts back evaluated expr', () => {
  const src = buildProbeSource('window.ytInitialPlayerResponse', 'nonce123');
  expect(src).toContain('nonce123');
  expect(src).toContain('postMessage');
  expect(src).toContain('ytInitialPlayerResponse');
});
