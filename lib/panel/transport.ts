import type { CaptionTrack } from '../extractors/youtube';
import type { VideoRef } from '../types';
import { t } from '../i18n';
import { escapeHtml } from './render';

// content 侧 getPayload 的返回形状：视频身份 + 页面侧已抓好的 YouTube 字幕轨/段落
export type PanelPayload = VideoRef & { tracks?: CaptionTrack[] };

// 面板请求传输层：payload 获取 + 按选轨缓存 + 字幕轨列表。
// 与视图/状态机解耦——只关心"拿到页面 payload"和"有哪些字幕轨"，
// 便于单独推理缓存与去重逻辑（SummaryPanel 只做 UI 与动作编排）。
export class PanelTransport {
  // payload 按选轨缓存：八个动作此前各自重跑 getPayload——YouTube 侧意味着
  // 每次都走一遍四级字幕级联（切轨/PO Token 抓取对播放器有可见副作用）。
  // 换视频时 content.ts 销毁重建面板，Map 随之失效；选轨变更天然换键。
  // 抓包失败不缓存（reject 摘键），下次动作可重试
  private cache = new Map<string, Promise<PanelPayload | null>>();
  tracks: CaptionTrack[] = [];

  constructor(
    private shadow: ShadowRoot,
    private getPayload: (pickedTrack?: CaptionTrack) => Promise<PanelPayload | null>,
    private getTracks: (() => Promise<CaptionTrack[]>) | undefined,
    private alive: () => boolean,
  ) {}

  // 用户显式选轨（'auto' 或缺省 → undefined 走语言偏好）；多轨视频才有此下拉
  pickedTrack(): CaptionTrack | undefined {
    const sel = this.shadow.querySelector<HTMLSelectElement>('.vs-track');
    const i = Number(sel?.value);
    return Number.isInteger(i) && i >= 0 ? this.tracks[i] : undefined;
  }

  // 面板内统一取 payload：按下拉当前值分键（'auto'/序号），同轨动作复用
  payload(): Promise<PanelPayload | null> {
    const key = this.shadow.querySelector<HTMLSelectElement>('.vs-track')?.value ?? 'auto';
    let p = this.cache.get(key);
    if (!p) {
      p = Promise.resolve(this.getPayload(this.pickedTrack()));
      // reject 与 null（导航期取到的 payload 会被页面侧丢弃返回 null）都摘键——
      // 留住 null 会让本面板后续所有动作静默空转
      void p.then(
        v => { if (v == null) this.cache.delete(key); },
        () => this.cache.delete(key),
      );
      this.cache.set(key, p);
    }
    return p;
  }

  // 惰性加载字幕轨列表——>1 轨才显示下拉；加载失败静默隐藏（B站无此能力也不显示）
  async loadTracks(): Promise<void> {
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
}
