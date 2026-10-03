import { describe, it, expect } from 'vitest';
import { escapeHtml, renderChaptersHtml, renderSummaryHtml } from '../lib/panel/render';
import { fmtTs } from '../lib/summarize/transcript';

const s = { tldr: 'T', keyPoints: ['<b>x</b>'], chapters: [{ ts: 83, title: 'c', summary: 's' }] };

describe('render', () => {
  it('escapes html in user content', () => {
    expect(escapeHtml('<b>')).toBe('&lt;b&gt;');
    expect(renderSummaryHtml(s)).toContain('&lt;b&gt;');
    expect(renderSummaryHtml(s)).not.toContain('<b>x</b>');
  });
  it('chapters render data-ts and formatted time', () => {
    const html = renderChaptersHtml(s.chapters);
    expect(html).toContain('data-ts="83"');
    expect(html).toContain(fmtTs(83));
  });
});
