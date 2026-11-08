import type { Summary } from '../types';
import { fmtTs } from '../summarize/transcript';

// 分享长图：把结构化总结排版成一张 PNG。分两步：
// 1) buildImageBlocks：纯函数，把 Summary 摊平成可绘制的语义块（便于单测）
// 2) renderSummaryImage：canvas 逐行绘制，零依赖、不联网，content script 内直接可用
export type ImageBlock =
  | { kind: 'title'; text: string }
  | { kind: 'url'; text: string }
  | { kind: 'verdict'; text: string }
  | { kind: 'section'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullet'; text: string }
  | { kind: 'chapter'; ts: number; title: string; sub: string }
  | { kind: 'footer'; text: string };

export function buildImageBlocks(s: Summary, title: string, url?: string, dateStr = ''): ImageBlock[] {
  const footer: ImageBlock = { kind: 'footer', text: dateStr ? `由 视频总结 生成 · ${dateStr}` : '由 视频总结 生成' };
  const blocks: ImageBlock[] = [{ kind: 'title', text: title }];
  if (url) blocks.push({ kind: 'url', text: url });
  if (s.rawText) {
    for (const p of s.rawText.split(/\n{2,}/)) if (p.trim()) blocks.push({ kind: 'paragraph', text: p.trim() });
    blocks.push(footer);
    return blocks;
  }
  if (s.verdict) blocks.push({ kind: 'verdict', text: s.verdict });
  blocks.push({ kind: 'section', text: '概述' }, { kind: 'paragraph', text: s.tldr });
  if (s.keyPoints.length) {
    blocks.push({ kind: 'section', text: '要点' });
    for (const k of s.keyPoints) blocks.push({ kind: 'bullet', text: k });
  }
  if (s.chapters.length) {
    blocks.push({ kind: 'section', text: '章节' });
    for (const c of s.chapters) blocks.push({ kind: 'chapter', ts: c.ts, title: c.title, sub: c.summary });
  }
  blocks.push(footer);
  return blocks;
}

const FONT_STACK = '"PingFang SC","Microsoft YaHei","Hiragino Sans GB","Segoe UI",system-ui,sans-serif';
const font = (weight: number, size: number) => `${weight} ${size}px ${FONT_STACK}`;

interface DrawItem {
  text: string;
  font: string;
  color: string;
  x: number;
  lineHeight: number;
  marginTop: number;
}

// 逐字符换行：对中文按字切最自然；英文长单词可能被切，但分享图可接受。
function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    if (raw === '') { out.push(''); continue; }
    let line = '';
    for (const ch of raw) {
      const next = line + ch;
      if (line && ctx.measureText(next).width > maxWidth) {
        out.push(line);
        line = ch === ' ' ? '' : ch;
      } else {
        line = next;
      }
    }
    out.push(line);
  }
  return out;
}

function toDrawItems(blocks: ImageBlock[], pad: number): DrawItem[] {
  const items: DrawItem[] = [];
  for (const b of blocks) {
    switch (b.kind) {
      case 'title':
        items.push({ text: b.text, font: font(700, 34), color: '#111827', x: pad, lineHeight: 46, marginTop: 0 });
        break;
      case 'url':
        items.push({ text: b.text, font: font(400, 17), color: '#9ca3af', x: pad, lineHeight: 24, marginTop: 8 });
        break;
      case 'verdict':
        items.push({ text: b.text, font: font(600, 21), color: '#2563eb', x: pad, lineHeight: 30, marginTop: 18 });
        break;
      case 'section':
        items.push({ text: b.text, font: font(700, 26), color: '#111827', x: pad, lineHeight: 36, marginTop: 30 });
        break;
      case 'paragraph':
        items.push({ text: b.text, font: font(400, 21), color: '#374151', x: pad, lineHeight: 32, marginTop: 12 });
        break;
      case 'bullet':
        items.push({ text: `• ${b.text}`, font: font(400, 21), color: '#374151', x: pad + 12, lineHeight: 32, marginTop: 10 });
        break;
      case 'chapter':
        items.push({ text: `[${fmtTs(b.ts)}] ${b.title}`, font: font(700, 21), color: '#111827', x: pad, lineHeight: 30, marginTop: 18 });
        if (b.sub) items.push({ text: b.sub, font: font(400, 19), color: '#6b7280', x: pad, lineHeight: 28, marginTop: 4 });
        break;
      case 'footer':
        items.push({ text: b.text, font: font(400, 16), color: '#9ca3af', x: pad, lineHeight: 22, marginTop: 30 });
        break;
    }
  }
  return items;
}

export async function renderSummaryImage(
  blocks: ImageBlock[],
  opts: { width?: number; padding?: number; scale?: number } = {},
): Promise<Blob | null> {
  if (typeof document === 'undefined') return null;
  const W = opts.width ?? 900;
  const PAD = opts.padding ?? 56;
  const SCALE = opts.scale ?? 2;

  const canvas = document.createElement('canvas');
  const measure = canvas.getContext('2d');
  if (!measure) return null;
  const contentW = W - PAD * 2;

  // 先量高（不改画布尺寸，只用 measureText）
  let y = PAD;
  const laid: { lines: string[]; item: DrawItem; top: number }[] = [];
  for (const item of toDrawItems(blocks, PAD)) {
    measure.font = item.font;
    const lines = wrapText(measure, item.text, contentW - (item.x - PAD));
    y += item.marginTop;
    laid.push({ lines, item, top: y });
    y += lines.length * item.lineHeight;
  }
  const H = y + PAD;

  canvas.width = Math.round(W * SCALE);
  canvas.height = Math.round(H * SCALE);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#2563eb';
  ctx.fillRect(0, 0, W, 6);
  ctx.textBaseline = 'top';
  for (const { lines, item, top } of laid) {
    ctx.font = item.font;
    ctx.fillStyle = item.color;
    lines.forEach((ln, i) => {
      ctx.fillText(ln, item.x, top + i * item.lineHeight);
    });
  }
  return await new Promise<Blob | null>(resolve => canvas.toBlob(b => resolve(b), 'image/png'));
}
