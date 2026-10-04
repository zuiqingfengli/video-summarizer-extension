import type { Chapter, MindmapNode, Summary } from '../types';
import { fmtTs } from '../summarize/transcript';

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function renderChaptersHtml(chapters: Chapter[]): string {
  return chapters.map(c =>
    `<button class="vs-chapter" data-ts="${Number(c.ts) || 0}"><span class="vs-ts">${fmtTs(c.ts)}</span><b>${escapeHtml(c.title)}</b><p>${escapeHtml(c.summary)}</p></button>`
  ).join('');
}

export function renderSummaryHtml(s: Summary, title?: string, debug?: string): string {
  const titleHtml = title ? `<p class="vs-title">${escapeHtml(title)}</p>` : '';
  const debugHtml = debug ? `<p class="vs-debug">${escapeHtml(debug)}</p>` : '';
  if (s.rawText) return `${titleHtml}<div class="vs-raw">${escapeHtml(s.rawText)}</div>${debugHtml}`;
  const verdictHtml = s.verdict ? `<p class="vs-verdict">${escapeHtml(s.verdict)}</p>` : '';
  return `${titleHtml}${verdictHtml}
    <p class="vs-tldr">${escapeHtml(s.tldr)}</p>
    <ul class="vs-points">${s.keyPoints.map(k => `<li>${escapeHtml(k)}</li>`).join('')}</ul>
    <div class="vs-chapters">${renderChaptersHtml(s.chapters)}</div>${debugHtml}`;
}

// 思维导图：递归嵌套 <ul>，分支用 <details open><summary> 可折叠（默认展开），
// 叶子为纯文本 <li>；根节点渲染为顶层 <details open>（根标题即标题行）。
// title 来自 LLM 输出，视同不可信内容一律 escapeHtml。
export function renderMindmapHtml(root: MindmapNode): string {
  const nodeHtml = (node: MindmapNode): string => {
    const title = escapeHtml(node.title);
    if (node.children?.length) {
      return `<details open><summary>${title}</summary><ul>${node.children.map(c => `<li>${nodeHtml(c)}</li>`).join('')}</ul></details>`;
    }
    return title;
  };
  return `<div class="vs-mm">${nodeHtml(root)}</div>`;
}
