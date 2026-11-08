import type { Summary } from '../types';
import { fmtTs } from '../summarize/transcript';
import { escapeHtml } from './render';

// 构建「可直接粘进 Notion」的富文本 HTML：标题/引用/小节/列表/章节层级都由
// 语义标签表达，Notion 粘贴 HTML 时会转换成对应 block。纯函数、无副作用。
export function renderNotionHtml(s: Summary, title: string, url?: string): string {
  const parts: string[] = [`<h1>${escapeHtml(title)}</h1>`];
  if (url) parts.push(`<p><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`);
  parts.push('<p><em>由 AI 生成的视频结构化总结</em></p>');
  if (s.rawText) {
    // 降级结果：LLM 输出非 JSON 时只有 rawText，按空行拆段
    for (const p of s.rawText.split(/\n{2,}/)) if (p.trim()) parts.push(`<p>${escapeHtml(p.trim())}</p>`);
    return parts.join('\n');
  }
  if (s.verdict) parts.push(`<blockquote>${escapeHtml(s.verdict)}</blockquote>`);
  parts.push('<h2>概述</h2>', `<p>${escapeHtml(s.tldr)}</p>`);
  if (s.keyPoints.length) {
    parts.push('<h2>要点</h2>', `<ul>${s.keyPoints.map(k => `<li>${escapeHtml(k)}</li>`).join('')}</ul>`);
  }
  if (s.chapters.length) {
    parts.push('<h2>章节</h2>');
    for (const c of s.chapters) {
      parts.push(`<h3>[${fmtTs(c.ts)}] ${escapeHtml(c.title)}</h3>`, `<p>${escapeHtml(c.summary)}</p>`);
    }
  }
  return parts.join('\n');
}
