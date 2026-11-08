import { describe, expect, it } from 'vitest';
import { renderNotionHtml } from '../lib/panel/notion-format';
import type { Summary } from '../lib/types';

const base: Summary = {
  verdict: '值得看：内容扎实',
  tldr: '总体概述',
  keyPoints: ['要点A', '要点B'],
  chapters: [
    { ts: 5, title: '开场', summary: '开场内容' },
    { ts: 65, title: '中段<危险>', summary: '中段内容' },
  ],
};

describe('renderNotionHtml', () => {
  it('包含标题、引用、小节、列表与章节层级', () => {
    const html = renderNotionHtml(base, '我的标题', 'https://x.test/a?b=1&c=2');
    expect(html).toContain('<h1>我的标题</h1>');
    expect(html).toContain('<blockquote>值得看：内容扎实</blockquote>');
    expect(html).toContain('<h2>概述</h2>');
    expect(html).toContain('<p>总体概述</p>');
    expect(html).toContain('<h2>要点</h2>');
    expect(html).toContain('<li>要点A</li>');
    expect(html).toContain('<h2>章节</h2>');
    expect(html).toContain('[0:05] 开场');
    expect(html).toContain('[1:05]');
    // 链接 href 需转义 & —— 否则 HTML 非法
    expect(html).toContain('<a href="https://x.test/a?b=1&amp;c=2">');
  });

  it('转义不可信文本（标题与章节里的尖括号）', () => {
    const html = renderNotionHtml(base, '标题<i>', undefined);
    expect(html).toContain('标题&lt;i&gt;');
    expect(html).toContain('中段&lt;危险&gt;');
    expect(html).not.toContain('<i>');
    expect(html).not.toContain('<危险>');
  });

  it('rawText 降级：按空行拆段且不含小节标题', () => {
    const s: Summary = { tldr: '', keyPoints: [], chapters: [], rawText: '第一段\n\n第二段' };
    const html = renderNotionHtml(s, 'T');
    expect(html).toContain('<p>第一段</p>');
    expect(html).toContain('<p>第二段</p>');
    expect(html).not.toContain('<h2>概述</h2>');
    expect(html).not.toContain('<blockquote>');
  });
});
