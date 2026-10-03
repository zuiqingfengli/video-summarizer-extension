import { describe, it, expect } from 'vitest';
import { fmtTs, formatSegments, chunkSegments, CHUNK_MAX, SINGLE_CALL_MAX } from '../lib/summarize/transcript';
import type { TranscriptSegment } from '../lib/types';

const seg = (start: number, text: string): TranscriptSegment => ({ start, duration: 1, text });

describe('fmtTs', () => {
  it('formats mm:ss and h:mm:ss', () => {
    expect(fmtTs(83)).toBe('1:23');
    expect(fmtTs(3723)).toBe('1:02:03');
  });
  it('clamps negatives and floors fractions', () => {
    expect(fmtTs(-5)).toBe('0:00');
    expect(fmtTs(61.9)).toBe('1:01');
  });
});

describe('formatSegments', () => {
  it('prefixes each line with timestamp', () => {
    expect(formatSegments([seg(0, 'a'), seg(61, 'b')])).toBe('[0:00] a\n[1:01] b');
  });
  it('empty input → empty string', () => {
    expect(formatSegments([])).toBe('');
  });
});

describe('chunkSegments', () => {
  it('single chunk when small', () => {
    const chunks = chunkSegments([seg(0, 'a'), seg(5, 'b')], 100);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].start).toBe(0);
  });
  it('splits at segment boundary preserving order', () => {
    const segs = Array.from({ length: 10 }, (_, i) => seg(i * 60, 'x'.repeat(50)));
    const chunks = chunkSegments(segs, 200); // 每行 ~62 字符 → 每块 3 段
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks.every(c => c.text.length <= 200)).toBe(true);
    expect(chunks[1].start).toBe(180);
  });
  it('empty input → no chunks; oversized segment still emitted', () => {
    expect(chunkSegments([], 100)).toEqual([]);
    const chunks = chunkSegments([seg(7, 'y'.repeat(500))], 100);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].start).toBe(7);
  });
  it('exports sane limits', () => {
    expect(SINGLE_CALL_MAX).toBeGreaterThan(CHUNK_MAX);
  });
});
