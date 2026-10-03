import type { Chapter, Summary } from '../types';
import { fmtTs } from '../summarize/transcript';

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function renderChaptersHtml(chapters: Chapter[]): string {
  return chapters.map(c =>
    `<button class="vs-chapter" data-ts="${Number(c.ts) || 0}"><span class="vs-ts">${fmtTs(c.ts)}</span><b>${escapeHtml(c.title)}</b><p>${escapeHtml(c.summary)}</p></button>`
  ).join('');
}

export function renderSummaryHtml(s: Summary): string {
  if (s.rawText) return `<div class="vs-raw">${escapeHtml(s.rawText)}</div>`;
  return `
    <p class="vs-tldr">${escapeHtml(s.tldr)}</p>
    <ul class="vs-points">${s.keyPoints.map(k => `<li>${escapeHtml(k)}</li>`).join('')}</ul>
    <div class="vs-chapters">${renderChaptersHtml(s.chapters)}</div>`;
}
