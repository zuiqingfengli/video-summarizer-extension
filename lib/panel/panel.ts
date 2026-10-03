import { browser } from 'wxt/browser';
import { renderSummaryHtml, escapeHtml } from './render';
import type { SummarizeResponse } from '../summarize-service';

type SettingsResponse = { ok?: boolean; settings?: { panelDefaultOpen?: boolean } };

const CSS = `
:host{all:initial}
.vs-fab{position:fixed;right:16px;top:120px;z-index:99999;background:#2563eb;color:#fff;border:0;border-radius:20px;padding:8px 14px;font:13px sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3)}
.vs-panel{position:fixed;right:0;top:0;bottom:0;width:340px;z-index:99998;background:#fff;color:#111;font:13px/1.6 sans-serif;box-shadow:-2px 0 12px rgba(0,0,0,.15);display:flex;flex-direction:column}
.vs-head{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid #eee;font-weight:600}
.vs-body{flex:1;overflow-y:auto;padding:12px 14px}
.vs-close{border:0;background:none;cursor:pointer;font-size:16px}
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
.vs-actions{padding:8px 14px;border-top:1px solid #eee;display:flex;gap:8px}
.vs-actions button{flex:1;padding:6px;border:1px solid #d1d5db;border-radius:6px;background:#fff;cursor:pointer}
.vs-actions button:disabled{opacity:.5;cursor:default}
`;

type State = 'idle' | 'loading' | 'done' | 'error';

export class SummaryPanel {
  private root: HTMLDivElement;
  private shadow: ShadowRoot;
  private state: State = 'idle';
  private inFlight = false;
  private destroyed = false;

  constructor(private getPayload: () => Promise<any>) {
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
      <div class="vs-body"></div>
      <div class="vs-actions"><button class="vs-regen">重新生成</button><button class="vs-settings">设置</button></div>`;
    this.shadow.appendChild(p);
    p.querySelector('.vs-close')!.addEventListener('click', () => { p.remove(); this.renderFab(); });
    p.querySelector('.vs-regen')!.addEventListener('click', () => void this.summarize(true));
    p.querySelector('.vs-settings')!.addEventListener('click', () => {
      browser.runtime.sendMessage({ type: 'OPEN_OPTIONS' }).catch(() => {});
    });
  }

  destroy() {
    this.destroyed = true;
    this.root.remove();
  }

  // 请求进行中面板可能被关闭，此时 .vs-body 已不在 shadow 中——调用方必须判空。
  private body(): HTMLElement | null {
    return this.shadow.querySelector('.vs-body');
  }

  private setRegenDisabled(disabled: boolean) {
    const btn = this.shadow.querySelector<HTMLButtonElement>('.vs-regen');
    if (btn) btn.disabled = disabled;
  }

  private showLoading() {
    const b = this.body();
    if (b) b.innerHTML = '<p>正在生成总结…</p><p class="vs-hint">端侧模型推理可能需要 1-2 分钟，请耐心等待</p>';
  }

  async summarize(regenerate = false) {
    if (this.destroyed) return;
    // 防并发：请求进行中不重复发起（避免重复付费调用）；重开的面板仅恢复 loading 态
    if (this.inFlight) { this.showLoading(); this.setRegenDisabled(true); return; }
    this.inFlight = true;
    this.state = 'loading';
    this.setRegenDisabled(true);
    this.showLoading();
    try {
      const payload = await this.getPayload();
      const res = await browser.runtime.sendMessage({ type: 'SUMMARIZE', regenerate, ...payload }) as SummarizeResponse | undefined;
      if (this.destroyed) return;
      const b = this.body();
      if (!b) return; // 面板已关闭；inFlight 在 finally 复位，结果直接丢弃
      if (res?.ok) {
        this.state = 'done';
        b.innerHTML = renderSummaryHtml(res.summary);
        b.querySelectorAll<HTMLElement>('.vs-chapter').forEach(el =>
          el.addEventListener('click', () => this.seek(Number(el.dataset.ts))));
      } else {
        this.state = 'error';
        b.innerHTML = `<p class="vs-err">${escapeHtml(res?.message ?? '出错了')}</p>
          ${res?.code === 'NO_PROVIDER' ? '<p><a href="#" class="vs-go-settings">前往设置 API Key</a></p>' : ''}
          <button class="vs-retry">重试</button>`;
        b.querySelector('.vs-retry')?.addEventListener('click', () => void this.summarize(regenerate));
        b.querySelector('.vs-go-settings')?.addEventListener('click', e => {
          e.preventDefault();
          browser.runtime.sendMessage({ type: 'OPEN_OPTIONS' }).catch(() => {});
        });
      }
    } catch (e: any) {
      if (this.destroyed) return;
      const b = this.body();
      if (!b) return;
      this.state = 'error';
      b.innerHTML = `<p class="vs-err">${escapeHtml(String(e?.message ?? e))}</p>
        <button class="vs-retry">重试</button>`;
      b.querySelector('.vs-retry')?.addEventListener('click', () => void this.summarize(regenerate));
    } finally {
      this.inFlight = false;
      this.setRegenDisabled(false);
    }
  }

  private seek(ts: number) {
    // 页面可能含多个 video（广告/预览），优先取主播放器容器内的
    const v = document.querySelector<HTMLVideoElement>('#movie_player video')
      ?? document.querySelector<HTMLVideoElement>('.bpx-player-container video')
      ?? document.querySelector<HTMLVideoElement>('video');
    if (v) { v.currentTime = ts; void v.play(); }
  }
}
