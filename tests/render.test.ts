import { describe, it, expect } from 'vitest';
import { escapeHtml, renderChaptersHtml, renderMindmapHtml, renderSummaryHtml } from '../lib/panel/render';
import { fmtTs } from '../lib/summarize/transcript';

const s = { tldr: 'T', keyPoints: ['<b>x</b>'], chapters: [{ ts: 83, title: 'c', summary: 's' }] };

const mm = {
  title: '中心主题',
  children: [
    { title: '分支A', children: [{ title: '细节1' }, { title: '细节2' }] },
    { title: '叶子B' },
  ],
};

describe('render', () => {
  it('escapes html in user content', () => {
    expect(escapeHtml('<b>')).toBe('&lt;b&gt;');
    expect(renderSummaryHtml(s)).toContain('&lt;b&gt;');
    expect(renderSummaryHtml(s)).not.toContain('<b>x</b>');
  });
  it('verdict renders chip and escapes html', () => {
    const html = renderSummaryHtml({ ...s, verdict: '值得看：<b>x</b>' });
    expect(html).toContain('vs-verdict');
    expect(html).toContain('&lt;b&gt;');
    expect(html).not.toContain('值得看：<b>x</b>');
  });
  it('no verdict → no chip', () => {
    expect(renderSummaryHtml(s)).not.toContain('vs-verdict');
  });
  it('chapters render data-ts and formatted time', () => {
    const html = renderChaptersHtml(s.chapters);
    expect(html).toContain('data-ts="83"');
    expect(html).toContain(fmtTs(83));
  });
  it('mindmap renders nested details/summary with leaves as li', () => {
    const html = renderMindmapHtml(mm);
    // 根节点：顶层 details open，根标题即标题行
    expect(html).toContain('<div class="vs-mm"><details open><summary>中心主题</summary>');
    // 分支：details/summary 可折叠
    expect(html).toContain('<li><details open><summary>分支A</summary><ul>');
    // 叶子：纯文本 li
    expect(html).toContain('<li>细节1</li>');
    expect(html).toContain('<li>细节2</li>');
    expect(html).toContain('<li>叶子B</li>');
    // 嵌套结构合法性：details/ul/li 配对闭合
    expect((html.match(/<details/g) ?? []).length).toBe(2);
    expect((html.match(/<\/details>/g) ?? []).length).toBe(2);
    expect((html.match(/<ul>/g) ?? []).length).toBe(2);
  });
  it('mindmap escapes html in titles', () => {
    const html = renderMindmapHtml({ title: '<img src=x>', children: [{ title: '<script>1</script>' }] });
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).toContain('&lt;script&gt;1&lt;/script&gt;');
  });
  it('mindmap childless root renders title without details/ul', () => {
    expect(renderMindmapHtml({ title: 'Solo' })).toBe('<div class="vs-mm">Solo</div>');
  });
});
