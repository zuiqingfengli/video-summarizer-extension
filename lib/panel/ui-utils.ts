import { t } from '../i18n';
import { escapeHtml } from './render';

// 骨架屏 HTML：widths 为各条占位宽度百分比；hint 省略时不渲染提示行
export function skeletonHtml(widths: number[], hint?: string): string {
  const bars = widths.map(w => `<span class="vs-sk" style="width:${w}%"></span>`).join('');
  return `<div class="vs-skel">${bars}</div>${hint ? `<p class="vs-hint">${escapeHtml(hint)}</p>` : ''}`;
}

// 错误块 HTML：文案转义 + 可选附加 HTML + 重试按钮（调用方负责绑定 .vs-retry）
export function errorHtml(msg: string, extraHtml = ''): string {
  return `<p class="vs-err">${escapeHtml(msg)}</p>${extraHtml}<button class="vs-retry">${escapeHtml(t('btnRetry'))}</button>`;
}

// 纯数据下载（content script 侧 blob：无需 downloads 权限；blob: URL 一般不受页面 CSP 限制）
export function downloadText(filename: string, content: string, kind: 'md' | 'srt'): void {
  const blob = new Blob([content], { type: kind === 'md' ? 'text/markdown' : 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// 纯数据下载（任意 Blob）：分享长图用 PNG blob
export function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// 富文本剪贴板：写入 text/html（Notion/Word 等可识别为结构化内容），失败退回纯文本
export async function copyRichText(html: string, text: string): Promise<void> {
  const nav = navigator as Navigator & { clipboard?: { write?: (items: ClipboardItem[]) => Promise<void> } };
  if (nav.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    try {
      await nav.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        }),
      ]);
      return;
    } catch {
      /* 退回纯文本 */
    }
  }
  await copyText(text);
}

// clipboard API 需 secure context + 焦点；失败退回 textarea+execCommand
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

// 播放器 seek：页面可能含多个 video（广告/预览），优先主播放器容器内的
export function seekVideo(ts: number): void {
  const v = document.querySelector<HTMLVideoElement>('#movie_player video')
    ?? document.querySelector<HTMLVideoElement>('.bpx-player-container video')
    ?? document.querySelector<HTMLVideoElement>('video');
  if (v) { v.currentTime = ts; void v.play(); }
}
