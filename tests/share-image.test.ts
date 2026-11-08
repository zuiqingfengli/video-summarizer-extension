import { describe, expect, it } from 'vitest';
import { buildImageBlocks } from '../lib/panel/share-image';
import type { Summary } from '../lib/types';

const base: Summary = {
  verdict: '选择性看：干货在后半段',
  tldr: '总体概述',
  keyPoints: ['要点A', '要点B', '要点C'],
  chapters: [
    { ts: 0, title: '开场', summary: '开场内容' },
    { ts: 125, title: '核心', summary: '核心内容' },
  ],
};

describe('buildImageBlocks', () => {
  it('普通总结：标题→url→verdict→小节→要点→章节→页脚', () => {
    const blocks = buildImageBlocks(base, '标题X', 'https://x.test', '2026-11-08');
    expect(blocks[0]).toEqual({ kind: 'title', text: '标题X' });
    expect(blocks[1]).toEqual({ kind: 'url', text: 'https://x.test' });
    expect(blocks.some(b => b.kind === 'verdict')).toBe(true);
    expect(blocks.filter(b => b.kind === 'section').map(b => (b as { text: string }).text)).toEqual([
      '概述',
      '要点',
      '章节',
    ]);
    expect(blocks.filter(b => b.kind === 'bullet')).toHaveLength(3);
    const chapters = blocks.filter(b => b.kind === 'chapter');
    expect(chapters).toHaveLength(2);
    expect(chapters[1]).toMatchObject({ ts: 125, title: '核心' });
    const last = blocks[blocks.length - 1];
    expect(last.kind).toBe('footer');
    expect((last as { text: string }).text).toContain('2026-11-08');
  });

  it('无 verdict / 无 url 时相应块省略', () => {
    const s: Summary = { tldr: 't', keyPoints: [], chapters: [] };
    const blocks = buildImageBlocks(s, 'T');
    expect(blocks.some(b => b.kind === 'url')).toBe(false);
    expect(blocks.some(b => b.kind === 'verdict')).toBe(false);
    expect(blocks.some(b => b.kind === 'section')).toBe(true); // 仍有「概述」
  });

  it('rawText 降级：段落 + 页脚，不含小节/要点/章节', () => {
    const s: Summary = { tldr: '', keyPoints: [], chapters: [], rawText: '第一段\n\n第二段' };
    const blocks = buildImageBlocks(s, 'T');
    expect(blocks.filter(b => b.kind === 'paragraph').map(b => (b as { text: string }).text)).toEqual([
      '第一段',
      '第二段',
    ]);
    expect(blocks.some(b => b.kind === 'section')).toBe(false);
    expect(blocks[blocks.length - 1].kind).toBe('footer');
  });
});
