// 面板内的轻量提示条与分享确认框（从 panel.ts 抽出）——只操作传入的 body 元素，不含实例状态。
import { t } from '../i18n';

// body 顶部提示：不覆盖总结/导图内容，4s 自动消失；可选重试链接
export function showNotice(body: HTMLElement | null, msg: string, retry?: () => void): void {
  if (!body) return;
  body.querySelector('.vs-notice')?.remove();
  const n = document.createElement('div');
  n.className = 'vs-notice';
  n.setAttribute('role', 'status');
  n.setAttribute('aria-live', 'polite');
  const span = document.createElement('span');
  span.textContent = msg;
  n.appendChild(span);
  if (retry) {
    const a = document.createElement('a');
    a.href = '#';
    a.textContent = t('btnRetry');
    a.addEventListener('click', e => { e.preventDefault(); n.remove(); retry(); });
    n.appendChild(a);
  }
  body.prepend(n);
  // 带重试的错误提示保留到用户操作/下条 notice；纯提示 4s 自动消失
  if (!retry) setTimeout(() => n.remove(), 4_000);
}

// 分享前确认：telegra.ph 是公开第三方页面，发出去收不回——必须先让用户知情
export function confirmShare(body: HTMLElement | null): Promise<boolean> {
  return new Promise(resolve => {
    if (!body) return resolve(false);
    body.querySelector('.vs-notice')?.remove();
    const n = document.createElement('div');
    n.className = 'vs-notice';
    const span = document.createElement('span');
    span.textContent = t('shareConfirm');
    n.appendChild(span);
    const wrap = document.createElement('span');
    wrap.style.whiteSpace = 'nowrap';
    const mkBtn = (txt: string, v: boolean) => {
      const a = document.createElement('a');
      a.href = '#';
      a.textContent = txt;
      a.addEventListener('click', e => { e.preventDefault(); n.remove(); resolve(v); });
      return a;
    };
    wrap.appendChild(mkBtn(t('btnPublish'), true));
    const sep = document.createElement('span');
    sep.textContent = ' / ';
    wrap.appendChild(sep);
    wrap.appendChild(mkBtn(t('btnCancel'), false));
    n.appendChild(wrap);
    body.prepend(n);
  });
}
