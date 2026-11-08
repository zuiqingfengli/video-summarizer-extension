import { browser } from 'wxt/browser';
import { renderMindmapHtml, renderSummaryHtml, escapeHtml } from './render';
import { errText, t } from '../i18n';
import { plainizeMarkdown } from '../text-format';
import type { AskResponse, ExportResponse, MindmapResponse, QaHistoryResponse, ShareResponse, SummarizeResponse, TranscriptViewResponse } from '../summarize-service';
import type { CaptionTrack } from '../extractors/youtube';
import type { ProgressInfo, VideoRef } from '../types';
import { MT, type RuntimeMessage } from '../messages';
import { CSS } from './css';
import { ICON } from './icons';
import { ccRow, qaItem, qaSources } from './list-items';

type SettingsResponse = { ok?: boolean; settings?: { panelDefaultOpen?: boolean; autoSummarize?: boolean } };
// content 侧 getPayload 的返回形状：视频身份 + 页面侧已抓好的 YouTube 字幕轨/段落
type PanelPayload = VideoRef & { tracks?: CaptionTrack[] };

type Tab = 'summary' | 'mm' | 'cc' | 'qa';
type State = 'idle' | 'loading' | 'done' | 'error';

export class SummaryPanel {
  private root: HTMLDivElement;
  private shadow: ShadowRoot;
  private state: State = 'idle';
  private inFlight = false;      // SUMMARIZE 在飞
  private mmInFlight = false;    // MINDMAP 在飞
  private expInFlight = false;   // EXPORT 在飞
  private qaInFlight = false;    // ASK_VIDEO 在飞
  private webOn = false;         // 问答「联网」chip 状态（面板生命周期内记忆）
  private destroyed = false;
  // 当前 summarize 请求的关联号：SW 在 PROGRESS 推送里回显——
  // 同标签页内上一个视频的在飞请求进度不会串进本面板（SPA 轮询销毁有窗口期）
  private activeReqId: string | undefined;
  private tracks: CaptionTrack[] = [];
  private mmLoaded = false;      // 导图已生成过——tab 重复切换不重发请求
  private ccLoaded = false;      // 字幕已加载过
  private ccInFlight = false;
  private qaLoaded = false;      // 问答历史已回放过
  // payload 按选轨缓存：八个动作此前各自重跑 getPayload——YouTube 侧意味着
  // 每次都走一遍四级字幕级联（切轨/PO Token 抓取对播放器有可见副作用）。
  // 换视频时 content.ts 销毁重建面板，Map 随之失效；选轨变更天然换键。
  // 抓包失败不缓存（reject 摘键），下次动作可重试
  private payloadCache = new Map<string, Promise<PanelPayload | null>>();

  constructor(
    private getPayload: (pickedTrack?: CaptionTrack) => Promise<PanelPayload | null>,
    private getTracks?: () => Promise<CaptionTrack[]>,
    // 页面归属守卫：check() 轮询有窗口期（B站 1.5s），期间旧视频请求仍在飞——
    // isCurrent 由 content.ts 绑定到创建时的页面 key，任何回写/发请求前必须仍为真
    private isCurrent: () => boolean = () => true,
  ) {
    this.root = document.createElement('div');
    this.shadow = this.root.attachShadow({ mode: 'closed' }); // closed：防页面脚本合成点击触发付费调用
    const style = document.createElement('style');
    style.textContent = CSS;
    this.shadow.appendChild(style);
    document.documentElement.appendChild(this.root);
    // 全屏时整个宿主隐藏（面板+FAB），退出全屏自动恢复；YouTube/B站/播放器全屏通用
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    this.onFullscreenChange();
    this.renderFab();
    void this.maybeAutoOpen();
  }

  private onFullscreenChange = () => {
    this.root.style.display = document.fullscreenElement ? 'none' : '';
  };

  // 存活校验：destroyed 由 check() 轮询后置位——轮询窗口内面板 DOM 还在、
  // 请求也在飞；isCurrent 即时判定，把"旧视频的回写/发请求"窗口压到 0
  private alive(): boolean {
    return !this.destroyed && this.isCurrent();
  }

  // panelDefaultOpen：自动展开并总结；autoSummarize：不展开但后台预生成
  // （点开即缓存命中，"秒开"感知）。best-effort——读设置失败不阻塞 FAB 手动路径。
  private async maybeAutoOpen() {
    try {
      const res = await browser.runtime.sendMessage({ type: MT.GET_SETTINGS }) as SettingsResponse;
      if (!this.alive()) return;
      if (res?.settings?.panelDefaultOpen) { this.open(); void this.summarize(); }
      else if (res?.settings?.autoSummarize) void this.summarize();
    } catch { /* 忽略：保持 FAB 手动入口可用 */ }
  }

  private renderFab() {
    const btn = document.createElement('button');
    btn.className = 'vs-fab';
    btn.title = t('fabTitle');
    btn.innerHTML = ICON.doc;
    btn.onclick = () => { this.open(); void this.summarize(); };
    this.shadow.appendChild(btn);
  }

  private open() {
    if (this.shadow.querySelector('.vs-panel')) return; // 已打开（含 autoOpen 与点击竞态）
    if (document.fullscreenElement) return;           // 全屏中不展开（FAB 此时也已隐藏）
    this.shadow.querySelector('.vs-fab')?.remove();
    // close() 销毁面板 DOM——懒加载标志一并重置，否则导图/字幕/问答历史重开后空视图
    this.mmLoaded = this.ccLoaded = this.qaLoaded = false;
    const p = document.createElement('div');
    p.className = 'vs-panel';
    p.innerHTML = `<div class="vs-head"><span>${t('extName')}</span><span class="vs-head-btns"><button class="vs-ibtn vs-settings" title="${t('btnSettings')}">${ICON.gear}</button><button class="vs-ibtn vs-close" title="${t('btnClose')}">${ICON.close}</button></span></div>
      <div class="vs-tabs"><button class="vs-tab active" data-tab="summary">${t('tabSummary')}</button><button class="vs-tab" data-tab="mm">${t('tabMm')}</button><button class="vs-tab" data-tab="cc">${t('tabCc')}</button><button class="vs-tab" data-tab="qa">${t('tabQa')}</button></div>
      <div class="vs-body"><div class="vs-summary-view"></div><div class="vs-mindmap-view" hidden></div><div class="vs-cc-view" hidden><input class="vs-cc-search" placeholder="${t('ccSearchPlaceholder')}"/><div class="vs-cc-list"></div></div><div class="vs-qa-view" hidden><div class="vs-qa-list"></div><p class="vs-qa-empty">${t('qaEmpty')}</p></div></div>
      <div class="vs-qa" hidden><input class="vs-qa-input" placeholder="${t('qaPlaceholder')}"/><button class="vs-qa-web" title="${t('qaWebHint')}">${t('qaWebToggle')}</button><button class="vs-qa-send" title="${t('btnAsk')}">${ICON.send}</button></div>
      <div class="vs-actions"><select class="vs-track" hidden></select><div class="vs-tools"><button class="vs-ibtn vs-regen" title="${t('btnRegen')}">${ICON.regen}</button><span class="vs-menu-wrap"><button class="vs-ibtn vs-exp" title="${t('btnExport')}">${ICON.download}</button><span class="vs-menu" hidden><button data-kind="md">${t('exportMd')}</button><button data-kind="srt">${t('exportSrt')}</button></span></span><button class="vs-ibtn vs-copy-md" title="${t('btnCopyMd')}">${ICON.copy}</button><button class="vs-ibtn vs-share" title="${t('btnShare')}">${ICON.share}</button></div></div>`;
    this.shadow.appendChild(p);
    p.querySelector('.vs-close')!.addEventListener('click', () => this.close());
    p.querySelectorAll<HTMLElement>('.vs-tab').forEach(t => {
      t.addEventListener('click', () => this.switchTab(t.dataset.tab as Tab));
    });
    p.querySelector('.vs-regen')!.addEventListener('click', () => void this.summarize(true));
    p.querySelector('.vs-copy-md')!.addEventListener('click', () => void this.copyMd());
    p.querySelector('.vs-share')!.addEventListener('click', () => void this.share());
    p.querySelector('.vs-settings')!.addEventListener('click', () => {
      browser.runtime.sendMessage({ type: MT.OPEN_OPTIONS }).catch(() => {});
    });
    // 导出下拉：按钮切换显隐，菜单项触发导出；面板内任意点击收起
    const menu = p.querySelector<HTMLElement>('.vs-menu')!;
    p.querySelector('.vs-exp')!.addEventListener('click', e => {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
    });
    menu.addEventListener('click', e => {
      e.stopPropagation();
      const kind = (e.target as HTMLElement).closest<HTMLElement>('[data-kind]')?.dataset.kind;
      menu.hidden = true;
      if (kind === 'md' || kind === 'srt') void this.exportKind(kind);
    });
    p.addEventListener('click', () => { menu.hidden = true; });
    // close() 只拆 DOM、webOn 留在实例上——重建时按实例状态恢复 chip 高亮，
    // 否则视觉上"关"着、实际仍在联网（状态撒谎，且悄把问题发给 bing.com）
    const webChip = p.querySelector('.vs-qa-web')!;
    webChip.classList.toggle('on', this.webOn);
    webChip.setAttribute('aria-pressed', String(this.webOn)); // 切换钮可访问语义
    webChip.addEventListener('click', () => {
      this.webOn = !this.webOn;
      webChip.classList.toggle('on', this.webOn);
      webChip.setAttribute('aria-pressed', String(this.webOn));
    });
    p.querySelector('.vs-qa-send')!.addEventListener('click', () => void this.ask());
    p.querySelector<HTMLInputElement>('.vs-qa-input')!.addEventListener('keydown', e => {
      // isComposing：中文输入法组词中按 Enter 是上屏候选词，不应触发提交
      if (e.key === 'Enter' && !e.isComposing) void this.ask();
    });
    // 字幕搜索：客户端侧过滤已渲染行（toLowerCase 双向转小写，中英通用）。
    // 行内 display 而非 hidden 属性——display 类选择器可覆盖 hidden，inline 最稳
    const ccSearch = p.querySelector<HTMLInputElement>('.vs-cc-search')!;
    ccSearch.addEventListener('input', () => {
      const q = ccSearch.value.trim().toLowerCase();
      p.querySelectorAll<HTMLElement>('.vs-cc-row').forEach(r => {
        r.style.display = q && !(r.textContent ?? '').toLowerCase().includes(q) ? 'none' : '';
      });
    });
    void this.loadTracks();
  }

  // 用户显式选轨（'auto' 或缺省 → undefined 走语言偏好）；多轨视频才有此下拉
  private pickedTrack(): CaptionTrack | undefined {
    const sel = this.shadow.querySelector<HTMLSelectElement>('.vs-track');
    const i = Number(sel?.value);
    return Number.isInteger(i) && i >= 0 ? this.tracks[i] : undefined;
  }

  // 面板内统一取 payload：按下拉当前值分键（'auto'/序号），同轨动作复用
  private payload(): Promise<PanelPayload | null> {
    const key = this.shadow.querySelector<HTMLSelectElement>('.vs-track')?.value ?? 'auto';
    let p = this.payloadCache.get(key);
    if (!p) {
      p = Promise.resolve(this.getPayload(this.pickedTrack()));
      // reject 与 null（导航期取到的 payload 会被页面侧丢弃返回 null）都摘键——
      // 留住 null 会让本面板后续所有动作静默空转
      void p.then(
        v => { if (v == null) this.payloadCache.delete(key); },
        () => this.payloadCache.delete(key),
      );
      this.payloadCache.set(key, p);
    }
    return p;
  }

  // 惰性加载字幕轨列表——>1 轨才显示下拉；加载失败静默隐藏（B站无此能力也不显示）
  private async loadTracks() {
    if (!this.getTracks) return;
    try {
      const tracks = await this.getTracks();
      if (!this.alive() || !Array.isArray(tracks) || tracks.length < 2) return;
      const sel = this.shadow.querySelector<HTMLSelectElement>('.vs-track');
      if (!sel) return;
      this.tracks = tracks;
      const label = (tr: CaptionTrack) =>
        `${tr.languageCode ?? '?'}${tr.kind === 'asr' ? t('trackAsr') : ''}${tr.name ? ` ${tr.name}` : ''}`;
      sel.innerHTML = `<option value="-1">${t('trackAuto')}</option>` +
        tracks.map((tr, i) => `<option value="${i}">${escapeHtml(label(tr))}</option>`).join('');
      sel.hidden = false;
    } catch {}
  }

  destroy() {
    this.destroyed = true;
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.root.remove();
  }

  // Alt+S 快捷键：开=展开并总结；关=收面板回 FAB
  toggle() {
    if (!this.alive()) return;
    if (this.shadow.querySelector('.vs-panel')) this.close();
    else { this.open(); void this.summarize(); }
  }

  private close() {
    this.shadow.querySelector('.vs-panel')?.remove();
    this.renderFab();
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

  private qaView(): HTMLElement | null {
    return this.shadow.querySelector('.vs-qa-view');
  }

  private ccView(): HTMLElement | null {
    return this.shadow.querySelector('.vs-cc-view');
  }

  private qaList(): HTMLElement | null {
    return this.shadow.querySelector('.vs-qa-list');
  }

  // 纯视图切换（无副作用）；导图懒加载由 switchTab 单独触发
  private setActiveTab(tab: Tab) {
    this.shadow.querySelectorAll<HTMLElement>('.vs-tab').forEach(t => {
      t.classList.toggle('active', t.dataset.tab === tab);
    });
    const sv = this.summaryView();
    const mv = this.mindmapView();
    const cv = this.ccView();
    const qv = this.qaView();
    const qaBar = this.shadow.querySelector<HTMLElement>('.vs-qa');
    if (sv) sv.hidden = tab !== 'summary';
    if (mv) mv.hidden = tab !== 'mm';
    if (cv) cv.hidden = tab !== 'cc';
    if (qv) qv.hidden = tab !== 'qa';
    if (qaBar) qaBar.hidden = tab !== 'qa';
  }

  private switchTab(tab: Tab) {
    this.setActiveTab(tab);
    // 导图首次激活才生成——不预加载省一次 LLM 调用；已生成则直接看（后台有 mm: 缓存）
    if (tab === 'mm' && !this.mmLoaded) void this.showMindmap();
    // 字幕/问答历史同为首次激活懒加载
    if (tab === 'cc' && !this.ccLoaded) void this.showTranscript();
    if (tab === 'qa' && !this.qaLoaded) void this.loadQaHistory();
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
    sv.innerHTML = `<p class="vs-err">${t('errContextInvalidated')}</p><button class="vs-retry">${t('btnRefresh')}</button>`;
    sv.querySelector('.vs-retry')?.addEventListener('click', () => location.reload());
    this.setActiveTab('summary');
  }

  private showLoading() {
    const sv = this.summaryView();
    if (!sv) return;
    sv.innerHTML = `<div class="vs-skel"><span class="vs-sk" style="width:55%"></span><span class="vs-sk" style="width:88%"></span><span class="vs-sk" style="width:76%"></span><span class="vs-sk" style="width:82%"></span><span class="vs-sk" style="width:40%"></span></div><p class="vs-hint">${t('loadingSummary')}</p>`;
    this.setActiveTab('summary');
  }

  // SW PROGRESS 推送：阶段文案更新骨架屏 hint；stream 增量切换为实时滚动输出
  // （流式产出是原始 JSON 文本——逐字显示="正在生成"的强感知，完成后被结构化渲染替换）
  onProgress(info: ProgressInfo) {
    if (!this.alive() || this.state !== 'loading') return;
    // 请求级关联：非本面板发起的 PROGRESS（同标签页旧视频的在飞请求）丢弃
    if (info.reqId !== this.activeReqId) return;
    const sv = this.summaryView();
    if (!sv) return;
    if (info.stage === 'stream' && typeof info.delta === 'string' && info.delta) {
      let pre = sv.querySelector<HTMLElement>('.vs-stream');
      if (!pre) {
        sv.innerHTML = '<pre class="vs-stream"></pre>';
        pre = sv.querySelector<HTMLElement>('.vs-stream');
      }
      if (pre) { pre.textContent += info.delta; pre.scrollTop = pre.scrollHeight; }
      return;
    }
    const hint = sv.querySelector<HTMLElement>('.vs-hint');
    if (!hint) return;
    if (info.stage === 'notes' && info.i != null && info.n != null) {
      hint.textContent = t('progNotes', [String(info.i), String(info.n)]);
      return;
    }
    if (info.stage === 'asr_chunk' && info.i != null && info.n != null) {
      hint.textContent = t('progAsrChunk', [String(info.i), String(info.n)]);
      return;
    }
    if (info.stage === 'asr') {
      hint.textContent = t(info.i === 2 ? 'progAsrTrans' : 'progAsrDown');
      return;
    }
    const key = info.stage === 'transcript' ? 'progTranscript' : info.stage === 'reduce' ? 'progReduce' : '';
    if (key) hint.textContent = t(key);
  }

  // SW 保活：长请求期间每 20s 戳一次 runtime——MV3 下 SW 空闲 ~30s 即被回收，
  // 云端 ASR/长视频总结动辄几分钟，SW 一死响应通道暴毙成「channel closed」裸错。
  // 兜底之一：SW 侧另有 alarms 自续命——页面计时器被后台节流停发时由闹钟顶上
  private sendRequest<T>(msg: RuntimeMessage): Promise<T | undefined> {
    const ping = setInterval(() => {
      browser.runtime.sendMessage({ type: MT.VS_PING }).catch(() => {});
    }, 20_000);
    return (browser.runtime.sendMessage(msg) as Promise<T | undefined>)
      .finally(() => clearInterval(ping));
  }

  async summarize(regenerate = false) {
    if (!this.alive()) return;
    // 防并发：请求进行中不重复发起（避免重复付费调用）；重开的面板仅恢复 loading 态
    if (this.inFlight) { this.showLoading(); this.setBtnDisabled('.vs-regen', true); return; }
    this.inFlight = true;
    this.state = 'loading';
    this.setBtnDisabled('.vs-regen', true);
    this.showLoading();
    try {
      const payload = await this.payload();
      if (!payload || !this.alive()) return;
      const reqId = crypto.randomUUID();
      this.activeReqId = reqId;
      const res = await this.sendRequest<SummarizeResponse>({ type: MT.SUMMARIZE, regenerate, reqId, ...payload });
      if (!this.alive()) return;
      const sv = this.summaryView();
      if (!sv) return; // 面板已关闭；inFlight 在 finally 复位，结果直接丢弃
      if (res?.ok) {
        this.state = 'done';
        // 重渲总结视图；标题行：res.title 为服务端权威标题，缺失时退回 payload 的页面标题
        sv.innerHTML = renderSummaryHtml(res.summary, res.title || payload?.title, res.debug);
        sv.querySelectorAll<HTMLElement>('.vs-chapter').forEach(el => {
          el.addEventListener('click', () => this.seek(Number(el.dataset.ts)));
        });
        // 调试行点击即复制完整身份链——"内容不对"类 bug 靠它一次定位归属
        const dbg = sv.querySelector<HTMLElement>('.vs-debug');
        if (dbg && res.debug) {
          dbg.style.cursor = 'copy';
          dbg.title = '点击复制诊断信息（反馈问题请粘贴此行）';
          dbg.addEventListener('click', () => {
            void this.copyText([
              `url: ${location.href}`,
              `debug: ${res.debug}`,
              `title: ${res.title ?? ''}`,
              `tldr: ${res.summary.tldr ?? ''}`,
              `kp0: ${res.summary.keyPoints?.[0] ?? ''}`,
            ].join('\n')).then(() => this.showNotice(t('noticeCopiedDiag')));
          });
        }
      } else {
        this.state = 'error';
        sv.innerHTML = `<p class="vs-err">${escapeHtml(errText(res))}</p>
          ${res?.code === 'NO_PROVIDER' ? `<p><a href="#" class="vs-go-settings">${t('goSettings')}</a></p>` : ''}
          <button class="vs-retry">${t('btnRetry')}</button>`;
        sv.querySelector('.vs-retry')?.addEventListener('click', () => void this.summarize(regenerate));
        sv.querySelector('.vs-go-settings')?.addEventListener('click', e => {
          e.preventDefault();
          browser.runtime.sendMessage({ type: MT.OPEN_OPTIONS }).catch(() => {});
        });
      }
    } catch (e: any) {
      if (!this.alive()) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      const sv = this.summaryView();
      if (!sv) return;
      this.state = 'error';
      sv.innerHTML = `<p class="vs-err">${escapeHtml(String(e?.message ?? e))}</p>
        <button class="vs-retry">${t('btnRetry')}</button>`;
      sv.querySelector('.vs-retry')?.addEventListener('click', () => void this.summarize(regenerate));
    } finally {
      this.inFlight = false;
      this.setBtnDisabled('.vs-regen', false);
    }
  }

  // 导图请求每次都走后台（后台有 'mm' 前缀缓存，重复点开开销小）
  private async showMindmap() {
    if (!this.alive()) return;
    // 与 summarize dedupe 同构：在飞时切到导图 tab，恢复 loading 态而非静默无反应
    if (this.mmInFlight) {
      const mv0 = this.mindmapView();
      if (mv0) mv0.innerHTML = `<div class="vs-skel"><span class="vs-sk" style="width:50%"></span><span class="vs-sk" style="width:70%"></span><span class="vs-sk" style="width:60%"></span></div><p class="vs-hint">${t('loadingMm')}</p>`;
      this.setActiveTab('mm');
      return;
    }
    const mv = this.mindmapView();
    if (!mv) return;
    this.mmInFlight = true;
    mv.innerHTML = `<div class="vs-skel"><span class="vs-sk" style="width:50%"></span><span class="vs-sk" style="width:70%"></span><span class="vs-sk" style="width:60%"></span></div><p class="vs-hint">${t('loadingMm')}</p>`;
    this.setActiveTab('mm');
    try {
      const payload = await this.payload();
      if (!payload || !this.alive()) return;
      const res = await this.sendRequest<MindmapResponse>({ type: MT.MINDMAP, ...payload });
      if (!this.alive()) return;
      const v = this.mindmapView();
      if (!v) return;
      if (res?.ok) {
        this.mmLoaded = true;
        v.innerHTML = renderMindmapHtml(res.mindmap);
      } else {
        v.innerHTML = `<p class="vs-err">${escapeHtml(errText(res))}</p>
          <button class="vs-retry">${t('btnRetry')}</button>`;
        v.querySelector('.vs-retry')?.addEventListener('click', () => void this.showMindmap());
      }
    } catch (e: any) {
      if (!this.alive()) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      const v = this.mindmapView();
      if (!v) return;
      v.innerHTML = `<p class="vs-err">${escapeHtml(String(e?.message ?? e))}</p>
        <button class="vs-retry">${t('btnRetry')}</button>`;
      v.querySelector('.vs-retry')?.addEventListener('click', () => void this.showMindmap());
    } finally {
      this.mmInFlight = false;
    }
  }

  // 「字幕」tab：store→请求携带→回源三级获取（GET_TRANSCRIPT）；字幕文本是
  // 页面侧不可信数据——一律 textContent 渲染，不走 innerHTML
  private async showTranscript() {
    const v = this.ccView();
    if (!v || this.ccInFlight) return;
    this.ccInFlight = true;
    const list = v.querySelector<HTMLElement>('.vs-cc-list');
    if (list) list.innerHTML = '<div class="vs-skel"><span class="vs-sk" style="width:70%"></span><span class="vs-sk" style="width:85%"></span><span class="vs-sk" style="width:60%"></span></div>';
    try {
      const payload = await this.payload();
      if (!payload || !this.alive()) return;
      const res = await this.sendRequest<TranscriptViewResponse>({ type: MT.GET_TRANSCRIPT, ...payload });
      if (!this.alive()) return;
      const l = this.ccView()?.querySelector<HTMLElement>('.vs-cc-list');
      if (!l) return;
      if (res?.ok) {
        this.ccLoaded = true;
        l.textContent = '';
        for (const s of res.segments) l.appendChild(ccRow(s, ts => this.seek(ts)));
        // 溯源行：字幕归属 cid/服务端标题/段数——内容与视频不符时直接据此定位
        if (res.debug) {
          const dbg = document.createElement('div');
          dbg.className = 'vs-debug';
          dbg.textContent = res.debug;
          l.appendChild(dbg);
        }
      } else {
        l.innerHTML = `<p class="vs-err">${escapeHtml(errText(res, 'errTranscript'))}</p><button class="vs-retry">${t('btnRetry')}</button>`;
        l.querySelector('.vs-retry')?.addEventListener('click', () => void this.showTranscript());
      }
    } catch (e: any) {
      if (!this.alive()) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      const l = this.ccView()?.querySelector<HTMLElement>('.vs-cc-list');
      if (l) {
        l.innerHTML = `<p class="vs-err">${escapeHtml(String(e?.message ?? e))}</p><button class="vs-retry">${t('btnRetry')}</button>`;
        l.querySelector('.vs-retry')?.addEventListener('click', () => void this.showTranscript());
      }
    } finally {
      this.ccInFlight = false;
    }
  }

  // 问答历史回放：SW 侧 qa:{vid} 持久化的问答对，首次激活 tab 时拉取
  private async loadQaHistory() {
    try {
      const payload = await this.payload();
      if (!payload || !this.alive()) return;
      const res = await this.sendRequest<QaHistoryResponse>({ type: MT.GET_QA_HISTORY, ...payload });
      if (!this.alive() || !res?.ok) return;
      this.qaLoaded = true; // 仅成功置位：失败时下次切 tab 可重试
      if (!res.entries.length) return;
      const list = this.qaList();
      if (!list) return;
      this.qaView()?.querySelector('.vs-qa-empty')?.remove();
      for (const e of res.entries) list.appendChild(qaItem(e.q, e.a, e.s));
      list.lastElementChild?.scrollIntoView({ block: 'nearest' });
    } catch { /* 历史回放失败静默：不阻塞新提问 */ }
  }

  private async exportKind(kind: 'md' | 'srt') {
    if (!this.alive() || this.expInFlight) return;
    this.expInFlight = true;
    this.setBtnDisabled('.vs-exp', true);
    try {
      const payload = await this.payload();
      if (!payload || !this.alive()) return;
      const res = await this.sendRequest<ExportResponse>({ type: MT.EXPORT, kind, ...payload });
      if (!this.alive()) return;
      if (res?.ok) {
        this.download(res.filename, res.content, kind);
      } else {
        this.showNotice(errText(res, 'errExport'), () => void this.exportKind(kind));
      }
    } catch (e: any) {
      if (!this.alive()) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      this.showNotice(String(e?.message ?? e), () => void this.exportKind(kind));
    } finally {
      this.expInFlight = false;
      this.setBtnDisabled('.vs-exp', false);
    }
  }

  // 复制 Markdown：复用 EXPORT md 内容写剪贴板——Obsidian/Notion 原生支持 MD 粘贴
  private async copyMd() {
    if (!this.alive() || this.expInFlight) return;
    this.expInFlight = true;
    try {
      const payload = await this.payload();
      if (!payload || !this.alive()) return;
      const res = await this.sendRequest<ExportResponse>({ type: MT.EXPORT, kind: 'md', ...payload });
      if (!this.alive()) return;
      if (res?.ok) {
        await this.copyText(res.content);
        this.showNotice(t('noticeCopiedMd'));
      } else {
        this.showNotice(errText(res, 'errExport'), () => void this.copyMd());
      }
    } catch (e: any) {
      if (!this.alive()) return;
      if (this.isDeadContext(e)) { this.showContextInvalidated(); return; }
      this.showNotice(String(e?.message ?? e), () => void this.copyMd());
    } finally {
      this.expInFlight = false;
    }
  }

  // 分享前确认：telegra.ph 是公开第三方页面，发出去收不回——必须先让用户知情
  private confirmShare(): Promise<boolean> {
    return new Promise(resolve => {
      const b = this.body();
      if (!b) return resolve(false);
      b.querySelector('.vs-notice')?.remove();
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
      b.prepend(n);
    });
  }

  // 分享：SW 端发 telegra.ph 匿名页，回链复制进剪贴板
  private async share() {
    if (!this.alive() || this.expInFlight) return;
    if (!await this.confirmShare()) return;
    if (!this.alive()) return;
    this.expInFlight = true;
    try {
      const payload = await this.payload();
      if (!payload || !this.alive()) return;
      const res = await this.sendRequest<ShareResponse>({ type: MT.SHARE, ...payload });
      if (!this.alive()) return;
      if (res?.ok) {
        await this.copyText(res.url);
        this.showNotice(t('noticeShared'));
      } else {
        this.showNotice(errText(res, 'errShare'), () => void this.share());
      }
    } catch (e: any) {
      if (!this.alive()) return;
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

  // body 顶部提示：不覆盖总结/导图内容，4s 自动消失；可选重试链接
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
      a.textContent = t('btnRetry');
      a.addEventListener('click', e => { e.preventDefault(); n.remove(); retry(); });
      n.appendChild(a);
    }
    b.prepend(n);
    // 带重试的错误提示保留到用户操作/下条 notice；纯提示 4s 自动消失
    if (!retry) setTimeout(() => n.remove(), 4_000);
  }

  private async ask() {
    if (!this.alive() || this.qaInFlight) return;
    const input = this.shadow.querySelector<HTMLInputElement>('.vs-qa-input');
    const q = input?.value.trim() ?? '';
    if (!q) return;
    const list = this.qaList();
    if (!list) return;
    this.qaInFlight = true;
    this.setBtnDisabled('.vs-qa-send', true);
    if (input) input.value = '';
    // QA 对追加到问答视图列表；该视图独立存在，重新生成总结不再清空问答记录
    this.qaView()?.querySelector('.vs-qa-empty')?.remove();
    const item = document.createElement('div');
    item.className = 'vs-qa-item';
    item.innerHTML = `<p class="vs-qa-q">${escapeHtml(q)}</p><p class="vs-qa-a">${t(this.webOn ? 'qaThinkingWeb' : 'qaThinking')}</p>`;
    list.appendChild(item);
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
      const payload = await this.payload();
      if (!payload || !this.alive()) return;
      const res = await this.sendRequest<AskResponse>({ type: MT.ASK_VIDEO, question: q, web: this.webOn || undefined, ...payload });
      // item.isConnected：等待期间面板被关/视图被清则结果无处安放，丢弃
      if (!this.alive() || !item.isConnected) return;
      const a = item.querySelector<HTMLElement>('.vs-qa-a');
      if (!a) return;
      if (res?.ok) {
        a.classList.remove('vs-err');
        a.textContent = plainizeMarkdown(res.answer); // P2 纯文本展示（pre-wrap），不引 markdown 库
        item.querySelector('.vs-qa-src')?.remove();
        if (res.sources?.length) qaSources(item, res.sources);
      } else {
        a.classList.add('vs-err');
        a.textContent = errText(res);
        this.restoreQuestion(q);
        this.addQaRetry(item, q);
      }
    } catch (e: any) {
      if (!this.alive() || !item.isConnected) return;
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
    btn.textContent = t('btnRetry');
    btn.addEventListener('click', () => {
      if (!this.alive() || this.qaInFlight) return;
      const a = item.querySelector<HTMLElement>('.vs-qa-a');
      if (a) { a.classList.remove('vs-err'); a.textContent = t(this.webOn ? 'qaThinkingWeb' : 'qaThinking'); }
      item.querySelector('.vs-qa-src')?.remove();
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
