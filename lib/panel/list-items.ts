import { t } from '../i18n';
import { plainizeMarkdown } from '../text-format';
import { fmtTs } from '../summarize/transcript';
import type { TranscriptSegment } from '../types';
import type { SearchHit } from '../web-search';

// 面板列表行的纯 DOM 构建。字幕/问答文本全是页面侧不可信数据——
// 一律 textContent 赋值，不走 innerHTML（XSS 防线集中在这些函数里）

// 「字幕」tab 的单行：时间戳 + 文本，点击跳转播放器进度
export function ccRow(s: TranscriptSegment, onSeek: (ts: number) => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = 'vs-cc-row';
  const ts = document.createElement('span');
  ts.className = 'vs-ts';
  ts.textContent = fmtTs(s.start);
  const txt = document.createElement('span');
  txt.className = 'vs-cc-text';
  txt.textContent = s.text;
  btn.append(ts, txt);
  btn.addEventListener('click', () => onSeek(s.start));
  return btn;
}

// 一条问答记录（历史回放与新回答共用）
export function qaItem(q: string, a: string, sources?: SearchHit[]): HTMLDivElement {
  const item = document.createElement('div');
  item.className = 'vs-qa-item';
  const qp = document.createElement('p');
  qp.className = 'vs-qa-q';
  qp.textContent = q;
  const ap = document.createElement('p');
  ap.className = 'vs-qa-a';
  ap.textContent = plainizeMarkdown(a);
  item.append(qp, ap);
  if (sources?.length) qaSources(item, sources);
  return item;
}

// 来源列表：DOM 构建（不 innerHTML）+ http(s) 白名单——搜索结果是不可信外部内容
export function qaSources(item: HTMLElement, sources: SearchHit[]) {
  const box = document.createElement('div');
  box.className = 'vs-qa-src';
  const label = document.createElement('span');
  label.className = 'vs-qa-src-t';
  label.textContent = t('qaSources');
  box.appendChild(label);
  for (const s of sources.slice(0, 5)) {
    if (!/^https?:/i.test(String(s?.url ?? ''))) continue;
    const a = document.createElement('a');
    a.href = s.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = `[${box.querySelectorAll('a').length + 1}] ${s.title || s.url}`;
    a.title = s.url;
    box.appendChild(a);
  }
  if (box.querySelector('a')) item.appendChild(box);
}
