import type { Summary, TranscriptSegment } from './types';
import { fmtTs } from './summarize/transcript';

// SRT 时间码 HH:MM:SS,mmm：毫秒三位、逗号分隔（与 fmtTs 的展示格式不同，勿复用）
export function fmtSrtTs(sec: number): string {
  // 非有限值/负数一律归零——SRT 不接受负时间码
  const ms = Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1_000) % 60;
  return `${p(h)}:${p(m)}:${p(s)},${p(ms % 1_000, 3)}`;
}

export function buildSrt(segments: TranscriptSegment[]): string {
  if (!segments.length) return '';
  return segments.map((seg, i) => {
    const start = Number.isFinite(seg.start) ? Math.max(0, seg.start) : 0;
    // SRT 要求 end > start：duration 缺失/非正时兜底 1s
    const dur = Number.isFinite(seg.duration) && seg.duration > 0 ? seg.duration : 1;
    // 文本内换行保留（SRT 允许多行字幕），统一 \r\n → \n
    const text = seg.text.replace(/\r\n?/g, '\n').trim();
    return `${i + 1}\n${fmtSrtTs(start)} --> ${fmtSrtTs(start + dur)}\n${text}`;
  }).join('\n\n') + '\n';
}

export function buildMarkdown(s: Summary, meta: { title: string; url?: string }): string {
  const lines: string[] = [`# ${meta.title}`, '', '> 由 AI 生成的视频结构化总结'];
  if (meta.url) lines.push(`> ${meta.url}`);
  lines.push('');
  // rawText 降级结果：LLM 输出非 JSON 时只有 rawText，直接输出原文
  if (s.rawText) {
    lines.push(s.rawText, '');
    return lines.join('\n');
  }
  if (s.verdict) lines.push(`> ${s.verdict}`, '');
  lines.push('## 概述', '', s.tldr, '');
  if (s.keyPoints.length) {
    lines.push('## 要点', '', ...s.keyPoints.map(k => `- ${k}`), '');
  }
  if (s.chapters.length) {
    lines.push('## 章节', '', ...s.chapters.map(c => `- [${fmtTs(c.ts)}] ${c.title} — ${c.summary}`), '');
  }
  return lines.join('\n');
}

// 文件名净化：Unicode 感知（\w 只覆盖 ASCII——中文标题会全塌成 '_'，须 \p{L}\p{N}）。
// 路径字符/控制字符 → '_'；空白、连续 '_'、首尾 '_.' 收敛；截断防超长路径
function safeName(s: string, max = 60): string {
  return s
    .replace(/\s+/g, '_')
    .replace(/[^\p{L}\p{N}._-]/gu, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[_.]+|[_.]+$/g, '')
    .slice(0, max);
}

export function exportFilename(videoId: string, kind: 'md' | 'srt', title?: string): string {
  // videoId 本身一般安全（BV/yt id 无路径字符），但过一遍 sanitize 更稳
  const safe = safeName(videoId, 80);
  const t = title ? safeName(title) : '';
  return `${t ? `${t}-` : ''}${safe}.${kind}`;
}
