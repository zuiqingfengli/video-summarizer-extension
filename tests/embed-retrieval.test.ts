import { describe, it, expect } from 'vitest';
import { chunkSegmentsForEmbedding, cosineSimilarity, selectContextByEmbedding } from '../lib/summarize/embed-retrieval';

const seg = (start: number, text: string) => ({ start, duration: 2, text });

describe('chunkSegmentsForEmbedding', () => {
  it('groups segments until target chars and keeps timestamps', () => {
    const chunks = chunkSegmentsForEmbedding(
      [seg(0, 'a'.repeat(6)), seg(2, 'b'.repeat(4)), seg(4, 'c'.repeat(6))], 10);
    expect(chunks.length).toBe(2);
    expect(chunks[0].text).toContain('[0:00]');
    expect(chunks[0].start).toBe(0);
  });

  it('skips empty text segments', () => {
    const chunks = chunkSegmentsForEmbedding([seg(0, ''), seg(2, 'hello')], 100);
    expect(chunks.map(c => c.text).join('')).toContain('hello');
  });

  it('caps at maxChunks', () => {
    const segs = Array.from({ length: 10 }, (_, i) => seg(i * 2, 'x'.repeat(20)));
    expect(chunkSegmentsForEmbedding(segs, 20, 3).length).toBe(3);
  });
});

describe('cosineSimilarity', () => {
  it('1 for identical, 0 for orthogonal, 0 for zero vector', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
  });
});

describe('selectContextByEmbedding', () => {
  const chunks = [
    { start: 0, end: 2, text: 'cook'.repeat(100) },   // 首块无关且长
    { start: 2, end: 4, text: '量子纠缠 explained' },  // 后块相关
  ];

  it('picks the semantically top chunk when budget is tight', () => {
    const out = selectContextByEmbedding({
      chunks, queryVec: [1, 0], chunkVecs: [[0, 1], [1, 0]], maxChars: 80, marker: '…[截断]',
    });
    expect(out).toContain('量子纠缠');
    expect(out).not.toContain('cook');
    expect(out.endsWith('…[截断]')).toBe(true);
  });

  it('keeps all chunks in time order when budget allows', () => {
    const out = selectContextByEmbedding({ chunks, queryVec: [1, 0], chunkVecs: [[0, 1], [1, 0]], maxChars: 10000, marker: '…' });
    expect(out.indexOf('cook')).toBeLessThan(out.indexOf('量子纠缠'));
    expect(out.endsWith('…')).toBe(false);
  });

  it('empty chunks -> empty string', () => {
    expect(selectContextByEmbedding({ chunks: [], queryVec: [1], chunkVecs: [], maxChars: 10, marker: '…' })).toBe('');
  });
});
