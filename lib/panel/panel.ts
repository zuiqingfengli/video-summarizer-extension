import { browser } from 'wxt/browser';
import { renderMindmapHtml, renderSummaryHtml, escapeHtml } from './render';
import type { AskResponse, ExportResponse, MindmapResponse, ShareResponse, SummarizeResponse } from '../summarize-service';
import type { CaptionTrack } from '../extractors/youtube';

type SettingsResponse = { ok?: boolean; settings?: { panelDefaultOpen?: boolean } };

const CSS = `
:host{all:initial}
.vs-fab{position:fixed;right:16px;top:120px;z-index:99999;background:#2563eb;color:#fff;border:0;border-radius:20px;padding:8px 14px;font:13px sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3)}
.vs-panel{position:fixed;right:0;top:0;bottom:0;width:340px;z-index:99998;background:#fff;color:#111;font:13px/1.6 sans-serif;box-shadow:-2px 0 12px rgba(0,0,0,.15);display:flex;flex-direction:column}
.vs-head{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid #eee;font-weight:600}
.vs-body{flex:1;overflow-y:auto;padding:12px 14px}
.vs-close{border:0;background:none;cursor:pointer;font-size:16px}
.vs-title{margin:0 0 8px;font-size:12px;color:#6b7280;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.vs-debug{margin:8px 0 0;font-size:11px;color:#9ca3af;font-family:monospace;word-break:break-all}
.vs-tldr{margin:0 0 10px;font-weight:600}
.vs-points{margin:0 0 12px;padding-left:18px}
.vs-points li{margin:3px 0}
.vs-raw{white-space:pre-wrap;color:#333}
.vs-chapter{display:block;width:100%;text-align:left;border:1px solid #e5e7eb;border-radius:8px;background:#fff;padding:8px;margin:6px 0;cursor:pointer;font:inherit}
.vs-chapter:hover{background:#f3f4f6}
.vs-ts{color:#2563eb;font-variant-numeric:tabular-nums;margin-right:8px}
.vs-chapter p{margin:4px 0 0;color:#555}
.vs-hint{color:#6b7280;font-size:12px}
.vs-err{color:#b91c1c}
.vs-retry{margin-top:8px;padding:5px 12px;border:1px solid #d1d5db;border-radius:6px;background:#fff;cursor:pointer}
.vs-go-settings{color:#2563eb}
.vs-actions{padding:8px 14px;border-top:1px solid #eee;display:flex;flex-wrap:wrap;gap:6px}
.vs-actions button{flex:1;min-width:56px;padding:5px 4px;border:1px solid #d1d5db;border-radius:6px;background:#fff;cursor:pointer;font-size:12px}
.vs-actions button:disabled{opacity:.5;cursor:default}
.vs-qa{display:flex;gap:6px;padding:8px 14px;border-top:1px solid #eee}
.vs-qa-input{flex:1;min-width:0;padding:6px 8px;border:1px solid #d1d5db;border-radius:6px;font:inherit}
.vs-qa-send{padding:6px 12px;border:0;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer}
.vs-qa-send:disabled{opacity:.5;cursor:default}
.vs-qa-item{margin:10px 0;padding:8px 10px;border-left:3px solid #d1d5db;background:#f9fafb;border-radius:4px}
.vs-qa-q{margin:0 0 4px;font-weight:600}
.vs-qa-a{margin:0;white-space:pre-wrap;color:#333}
.vs-notice{display:flex;justify-content:space-between;align-items:center;gap:8px;background:#fef3c7;color:#92400e;padding:6px 10px;border-radius:6px;margin-bottom:8px;font-size:12px}
.vs-notice a{color:#92400e;text-decoration:underline;cursor:pointer;white-space:nowrap}
.vs-track{width:100%;padding:5px 8px;border:1px solid #d1d5db;border-radius:6px;background:#fff;font:inherit;margin-bottom:6px}
.vs-back{color:#2563eb;display:inline-block;margin-bottom:8px}
.vs-mm ul{margin:4px 0 4px 2px;padding-left:16px;border-left:1px solid #e5e7eb}
.vs-mm li{margin:3px 0}
.vs-mm summary{cursor:pointer;font-weight:600}
.vs-mm>details>summary{font-size:14px}
`;

type State = 'idle' | 'loading' | 'done' | 'error';

export class SummaryPanel {
  private root: HTMLDivElement;
  private shadow: ShadowRoot;
  private state: State = 'idle';
  private inFlight = false;      // SUMMARIZE 在飞
  private mmInFlight = false;    // MINDMAP 在飞
  private expInFlight = false;   // EXPORT 在飞
  private qaInFlight = false;    // ASK_VIDEO 在飞
  private destroyed = false;
  private tracks: CaptionTrack[] = [];

  constructor(
    private getPayload: (pickedTrack?: CaptionTrack) => Promise<any>,
    private getTracks?: () => Promise<CaptionTrack[]>,
  ) {
    this.root = document.createElement('div');
    this.shadow = this.root.attachShadow({ mode: 'closed' }); // closed：防页面脚本合成点击触发付费调用
    const style = document.createElement('style');
    style.textContent = CSS;
    this.shadow.appendChild(style);
    document.documentElement.appendChild(this.root);
    this.renderFab();
    void this.maybeAutoOpen();
  }

  // panelDefaultOpen 设置：自动展开并总结。best-effort——读设置失败不阻塞 FAB 手动路径。
  private async maybeAutoOpen() {
    try {
      const res = await browser.runtime.sendMessage({ type: 'GET_SETTINGS' }) as SettingsResponse;
      if (this.destroyed || !res?.settings?.panelDefaultOpen) return;
      this.open();
      void this.summarize();
    } catch { /* 忽略：保持 FAB 手动入口可用 */ }
  }

  private renderFab() {
    const btn = document.createElement('button');
    btn.className = 'vs-fab';
    btn.textContent = '总结视频';
    btn.onclick = () => { this.open(); void this.summarize(); };
    this.shadow.appendChild(btn);
  }

  private open() {
    if (this.shadow.querySelector('.vs-panel')) return; // 已打开（含 autoOpen 与点击竞态）
    this.shadow.querySelector('.vs-fab')?.remove();
    const p = document.createElement('div');
    p.className = 'vs-panel';
    p.innerHTML = `<div class="vs-head"><span>视频总结</span><button class="vs-close">✕</button></div>
      <div class="vs-body"><div class="vs-summary-view"></div><div class="vs-mindmap-view" hidden></div></div>
      <div class="vs-qa"><input class="vs-qa-input" placeholder="问这个视频…"/><button class="vs-qa-send">提问</button></div>
      <div class="vs-actions"><select class="vs-track" hidden></select><button class="vs-regen">重新生成</button><button class="vs-mindmap">思维导图</button><button class="vs-exp-md">导出MD</button><button class="vs-copy-md">复制MD</button><button class="vs-exp-srt">导出字幕</button><button class="vs-share">分享</button><button class="vs-settings">设置</button></div>`;
    this.shadow.appendChild(p);
    p.querySelector('.vs-close')!.addEventListener('click', () => { p.remove(); this.renderFab(); });
    p.querySelector('.vs-regen')!.addEventListener('click', () => void this.summarize(true));
    p.querySelector('.vs-mindmap')!.addEventListener('click', () => void this.showMindmap());
    p.querySelector('.vs-exp-md')!.addEventListener('click', () => void this.exportKind('md'));
    p.querySelector('.vs-copy-md')!.addEventListener('click', () => void this.copyMd());
    p.querySelector('.vs-share')!.addEventListener('click', () => void this.share());
    p.querySelector('.vs-exp-srt')!.addEventListener('click', () => void this.exportKind('srt'));
    p.querySelector('.vs-settings')!.addEventListener('click', () => {
      browser.runtime.sendMessage({ type: 'OPEN_OPTIONS' }).catch(() => {});
    });
    p.querySelector('.vs-qa-send')!.addEventListener('click', () => void this.ask());
    p.querySelector<HTMLInputElement>('.vs-qa-input')!.addEventListener('keydown', e => {
      // isComposing：中文输入法组词中按 Enter 是上屏候选词，不应触发提交
      if (e.key === 'Enter' && !e.isComposing) void this.ask();
    });
    void this.loadTracks();
  }

  // 用户显式选轨（'auto' 或缺省 → undefined 走语言偏好）；多轨视频才有此下拉
  private pickedTrack(): CaptionTrack | undefined {
    const sel = this.shadow.querySelector<HTMLSelectElement>('.vs-track');
    const i = Number(sel?.value);
    return Number.isInteger(i) && i >= 0 ? this.tracks[i] : undefined;
  }

  // 惰性加载字幕轨列表——>1 轨才显示下拉；加载失败静默隐藏（B站无此能力也不显示）
  private async loadTracks() {
    if (!this.getTracks) return;
    try {
      const tracks = await this.getTracks();
      if (this.destroyed || !Array.isArray(tracks) || tracks.length < 2) return;
      const sel = this.shadow.querySelector<HTMLSelectElement>('.vs-track');
      if (!sel) return;
      this.tracks = tracks;
      const label = (t: CaptionTrack) =>
        `${t.languageCode ?? '?'}${t.kind === 'asr' ? '（自动生成）' : ''}${t.name ? ` ${t.name}` : ''}`;
      sel.innerHTML = `<option value="-1">字幕轨：自动（按总结语言）</option>` +
        tracks.map((t, i) => `<option value="${i}">${escapeHtml(label(t))}</option>`).join('');
      sel.hidden = false;
    } catch {}
  }

  destroy() {
    this.destroyed = true;
    this.root.remove();
  }

  // 请求进行中面板可能被关闭，此时各元素已不在 shadow 中——调用方必须判空。
  private body(): HTMLElement | null {
    return this.shadow.querySelector('.vs-body');
  }

  private summaryView(): HTMLElement | null {
    return this.shadow.querySelector('.vs-summary-view');
  }

  private mindmapView(): HTMLElement | null {
    return this.shadow.querySelector('.vs-mindmap-view');
  }

  // 总结/导图视图互斥切换；QA 项追加在总结视图内部，切到导图不丢
  private showView(name: 'summary' | 'mindmap') {
    const sv = this.summaryView();
    const mv = this.mindmapView();
    if (!sv || !mv) return;
    sv.hidden = name !== 'summary';
    mv.hidden = name !== 'mindmap';
  }

  private setBtnDisabled(selector: string, disabled: boolean) {
    const btn = this.shadow.querySelector<HTMLButtonElement>(selector);
    if (btn) btn.disabled = disabled;
  }

  // 扩展重载后旧 content script 变孤儿，sendMessage 抛 Extension context invalidated——
  // 技术错误用户看不懂，改为明确引导刷新页面（旧面板 DOM 刷新后自然消失）
  private isDeadContext(e: any): boolean {
    return String(e?.message ?? e).includes('Extension context invalidated');
  }

  private showContextInvalidated() {
    const sv = this.summaryView();
    if (!sv) return;
    sv.innerHTML = `<p class="vs-err">扩展已更新，请刷新本页面后重试</p><button class="vs-retry">刷新页面</button>`;
    sv.querySelector('.vs-retry')?.addEventListener('click', () => location.reload());
    this.showView('summary');
  }

  private showLoading() {
    const sv = this.summaryView();
    if (!sv) return;
    sv.innerHTML = '<p>正在生成总结…</p><p class="vs-hint">端侧模型推理可能需要 1-2 分钟，请耐心等待</p>';
    this.showView('summary');
  }

  async summarize(regenerate = false) {
    if (this.destroyed) return;
    // 防并发：请求进行中不重复发起（避免重复付费调用）；重开的面板仅恢复 loading 态
    if (this.inFlight) { this.showLoading(); this.setBtnDisabled('.vs-regen', true); return; }
    this.inFlight = true;
    this.state = 'loading';
    this.setBtnDisabled('.vs-regen', true);
    this.showLoading();
    try {
      const payload = await this.getPayload(this.pickedTrack());
      const res = await browser.runtime.sendMessage({ type: 'SUMMARIZE', regenerate, ...payload }) as SummarizeResponse | undefined;
      if (this.destroyed) return;
      const sv = this.summaryView();
      if (!sv) return; // 面板已关闭；inFlight 在 finally 复位，结果直接丢弃
      if (res?.ok) {
        this.state = 'done';
        // 重渲总结视图同时清空 QA 历史（重新生成语义）。
        // 标题行：res.title 为服务端权威标题，缺失时退回 payload 的页面标题
        sv.innerHTML = renderSummaryHtml(res.summary, res.title || payload?.title, res.debug);
        sv.querySelectorAll<HTMLElement>('.vs-chapter').forEach(el =>
          el.addEventListener('click', () => this.seek(Number(el.dataset.ts))));
      } else {
        this.state = 'error';
        sv.innerHTML = `<p class="vs-err">${escapeHtml(res?.message ?? '出错了')}</p>
          ${res?.code === 'NO_PROVIDER' ? '<p><a href="#" class="vs-go-settings">前往设置 API Key</a></p>' : ''}
          <button class="vs-retry">重试</button>`;
        sv.querySelector('.vs-retry')?.addEventListener('click', () => void this.summarize(regenerate));
        sv.querySelector('.vs-go-settings')?.addEventListener('click', e => {
          e.preventDefault();
          browser.runtime.sendMessage({ type: 'OPEN_OPTIONS' }).catch(() => {});
        });
      }
    } catch (e: any) {
      if (this.destroyed) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      const sv = this.summaryView();
      if (!sv) return;
      this.state = 'error';
      sv.innerHTML = `<p class="vs-err">${escapeHtml(String(e?.message ?? e))}</p>
        <button class="vs-retry">重试</button>`;
      sv.querySelector('.vs-retry')?.addEventListener('click', () => void this.summarize(regenerate));
    } finally {
      this.inFlight = false;
      this.setBtnDisabled('.vs-regen', false);
    }
  }

  // 导图请求每次都走后台（后台有 'mm' 前缀缓存，重复点开开销小）
  private async showMindmap() {
    if (this.destroyed) return;
    // 与 summarize dedupe 同构：在飞时重开面板，恢复 loading 态而非静默无反应
    if (this.mmInFlight) {
      const mv0 = this.mindmapView();
      if (mv0) mv0.innerHTML = '<p>正在生成思维导图…</p>';
      this.showView('mindmap');
      this.setBtnDisabled('.vs-mindmap', true);
      return;
    }
    const mv = this.mindmapView();
    if (!mv) return;
    this.mmInFlight = true;
    this.setBtnDisabled('.vs-mindmap', true);
    mv.innerHTML = '<p>正在生成思维导图…</p>';
    this.showView('mindmap');
    try {
      const payload = await this.getPayload(this.pickedTrack());
      const res = await browser.runtime.sendMessage({ type: 'MINDMAP', ...payload }) as MindmapResponse | undefined;
      if (this.destroyed) return;
      const v = this.mindmapView();
      if (!v) return;
      if (res?.ok) {
        v.innerHTML = `<a href="#" class="vs-back">← 返回总结</a>${renderMindmapHtml(res.mindmap)}`;
      } else {
        v.innerHTML = `<a href="#" class="vs-back">← 返回总结</a>
          <p class="vs-err">${escapeHtml(res?.message ?? '出错了')}</p>
          <button class="vs-retry">重试</button>`;
        v.querySelector('.vs-retry')?.addEventListener('click', () => void this.showMindmap());
      }
      this.wireBackLink(v);
    } catch (e: any) {
      if (this.destroyed) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      const v = this.mindmapView();
      if (!v) return;
      v.innerHTML = `<a href="#" class="vs-back">← 返回总结</a>
        <p class="vs-err">${escapeHtml(String(e?.message ?? e))}</p>
        <button class="vs-retry">重试</button>`;
      v.querySelector('.vs-retry')?.addEventListener('click', () => void this.showMindmap());
      this.wireBackLink(v);
    } finally {
      this.mmInFlight = false;
      this.setBtnDisabled('.vs-mindmap', false);
    }
  }

  private wireBackLink(view: HTMLElement) {
    view.querySelector('.vs-back')?.addEventListener('click', e => {
      e.preventDefault();
      this.showView('summary');
    });
  }

  private async exportKind(kind: 'md' | 'srt') {
    if (this.destroyed || this.expInFlight) return;
    this.expInFlight = true;
    this.setBtnDisabled('.vs-exp-md', true);
    this.setBtnDisabled('.vs-exp-srt', true);
    try {
      const payload = await this.getPayload(this.pickedTrack());
      const res = await browser.runtime.sendMessage({ type: 'EXPORT', kind, ...payload }) as ExportResponse | undefined;
      if (this.destroyed) return;
      if (res?.ok) {
        this.download(res.filename, res.content, kind);
      } else {
        this.showNotice(res?.message ?? '导出失败', () => void this.exportKind(kind));
      }
    } catch (e: any) {
      if (this.destroyed) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      this.showNotice(String(e?.message ?? e), () => void this.exportKind(kind));
    } finally {
      this.expInFlight = false;
      this.setBtnDisabled('.vs-exp-md', false);
      this.setBtnDisabled('.vs-exp-srt', false);
    }
  }

  // 复制 Markdown：复用 EXPORT md 内容写剪贴板——Obsidian/Notion 原生支持 MD 粘贴
  private async copyMd() {
    if (this.destroyed || this.expInFlight) return;
    this.expInFlight = true;
    try {
      const payload = await this.getPayload(this.pickedTrack());
      const res = await browser.runtime.sendMessage({ type: 'EXPORT', kind: 'md', ...payload }) as ExportResponse | undefined;
      if (this.destroyed) return;
      if (res?.ok) {
        await this.copyText(res.content);
        this.showNotice('已复制 Markdown，可直接粘贴到 Obsidian / Notion');
      } else {
        this.showNotice(res?.message ?? '导出失败', () => void this.copyMd());
      }
    } catch (e: any) {
      if (this.destroyed) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      this.showNotice(String(e?.message ?? e), () => void this.copyMd());
    } finally {
      this.expInFlight = false;
    }
  }

  // 分享：SW 端发 telegra.ph 匿名页，回链复制进剪贴板
  private async share() {
    if (this.destroyed || this.expInFlight) return;
    this.expInFlight = true;
    try {
      const payload = await this.getPayload(this.pickedTrack());
      const res = await browser.runtime.sendMessage({ type: 'SHARE', ...payload }) as ShareResponse | undefined;
      if (this.destroyed) return;
      if (res?.ok) {
        await this.copyText(res.url);
        this.showNotice('分享链接已复制到剪贴板');
      } else {
        this.showNotice(res?.message ?? '分享失败', () => void this.share());
      }
    } catch (e: any) {
      if (this.destroyed) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      this.showNotice(String(e?.message ?? e), () => void this.share());
    } finally {
      this.expInFlight = false;
    }
  }

  // clipboard API 需 secure context + 焦点；失败退回 textarea+execCommand
  private async copyText(text: string) {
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

  // content script 侧 blob 下载：无需 downloads 权限；a.download + blob: URL 一般不受页面 CSP 限制
  private download(filename: string, content: string, kind: 'md' | 'srt') {
    const blob = new Blob([content], { type: kind === 'md' ? 'text/markdown' : 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  // body 顶部 amber 提示：不覆盖总结/导图内容，3s 自动消失；可选重试链接
  private showNotice(msg: string, retry?: () => void) {
    const b = this.body();
    if (!b) return;
    b.querySelector('.vs-notice')?.remove();
    const n = document.createElement('div');
    n.className = 'vs-notice';
    const span = document.createElement('span');
    span.textContent = msg;
    n.appendChild(span);
    if (retry) {
      const a = document.createElement('a');
      a.href = '#';
      a.textContent = '重试';
      a.addEventListener('click', e => { e.preventDefault(); n.remove(); retry(); });
      n.appendChild(a);
    }
    b.prepend(n);
    // 带重试的错误提示保留到用户操作/下条 notice；纯提示 4s 自动消失
    if (!retry) setTimeout(() => n.remove(), 4_000);
  }

  private async ask() {
    if (this.destroyed || this.qaInFlight) return;
    const input = this.shadow.querySelector<HTMLInputElement>('.vs-qa-input');
    const q = input?.value.trim() ?? '';
    if (!q) return;
    const sv = this.summaryView();
    if (!sv) return;
    this.qaInFlight = true;
    this.setBtnDisabled('.vs-qa-send', true);
    if (input) input.value = '';
    // QA 对追加到总结视图尾部；重新生成会重渲总结视图，历史自然清空
    const item = document.createElement('div');
    item.className = 'vs-qa-item';
    item.innerHTML = `<p class="vs-qa-q">${escapeHtml(q)}</p><p class="vs-qa-a">思考中…</p>`;
    sv.appendChild(item);
    this.showView('summary'); // 在导图视图提问时切回总结视图，保证反馈可见
    item.scrollIntoView({ block: 'nearest' });
    await this.sendQuestion(q, item);
  }

  // 失败后把问题回填输入框（用户不必重打），仅在输入框仍为空时回填
  private restoreQuestion(q: string) {
    const input = this.shadow.querySelector<HTMLInputElement>('.vs-qa-input');
    if (input && !input.value) input.value = q;
  }

  private async sendQuestion(q: string, item: HTMLElement) {
    try {
      const payload = await this.getPayload(this.pickedTrack());
      const res = await browser.runtime.sendMessage({ type: 'ASK_VIDEO', question: q, ...payload }) as AskResponse | undefined;
      // item.isConnected：等待期间总结视图被重渲（如重新生成）则结果无处安放，丢弃
      if (this.destroyed || !item.isConnected) return;
      const a = item.querySelector<HTMLElement>('.vs-qa-a');
      if (!a) return;
      if (res?.ok) {
        a.classList.remove('vs-err');
        a.textContent = res.answer; // P2 纯文本展示（pre-wrap），不引 markdown 库
      } else {
        a.classList.add('vs-err');
        a.textContent = res?.message ?? '出错了';
        this.restoreQuestion(q);
        this.addQaRetry(item, q);
      }
    } catch (e: any) {
      if (this.destroyed || !item.isConnected) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      const a = item.querySelector<HTMLElement>('.vs-qa-a');
      if (!a) return;
      a.classList.add('vs-err');
      a.textContent = String(e?.message ?? e);
      this.restoreQuestion(q);
      this.addQaRetry(item, q);
    } finally {
      this.qaInFlight = false;
      this.setBtnDisabled('.vs-qa-send', false);
    }
  }

  // QA 失败重试：原位复用同一 QA 项重发，不在视图尾部新增重复条目
  private addQaRetry(item: HTMLElement, q: string) {
    if (item.querySelector('.vs-qa-retry')) return;
    const btn = document.createElement('button');
    btn.className = 'vs-retry vs-qa-retry';
    btn.textContent = '重试';
    btn.addEventListener('click', () => {
      if (this.destroyed || this.qaInFlight) return;
      const a = item.querySelector<HTMLElement>('.vs-qa-a');
      if (a) { a.classList.remove('vs-err'); a.textContent = '思考中…'; }
      btn.remove();
      this.qaInFlight = true;
      this.setBtnDisabled('.vs-qa-send', true);
      void this.sendQuestion(q, item);
    });
    item.appendChild(btn);
  }

  private seek(ts: number) {
    // 页面可能含多个 video（广告/预览），优先取主播放器容器内的
    const v = document.querySelector<HTMLVideoElement>('#movie_player video')
      ?? document.querySelector<HTMLVideoElement>('.bpx-player-container video')
      ?? document.querySelector<HTMLVideoElement>('video');
    if (v) { v.currentTime = ts; void v.play(); }
  }
}
