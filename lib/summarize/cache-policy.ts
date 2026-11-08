// 缓存身份/可信度/内容自校验 + 平台健康记账（从 summarize-service.ts 抽出）。
// 这些是围绕缓存键与缓存可信度的纯逻辑，独立于请求编排。
import type { CacheMeta, KVStore, Settings, Summary, TranscriptResult, VideoRef } from '../types';
import { VideoSummaryError } from '../types';
import { cacheKey, getCached } from '../cache';
import { loadTranscript, transcriptKey, trackMark } from '../transcript-store';
import { fingerprintTranscript } from '../content-hash';
import { listHistory } from '../history';
import { recordHealth } from '../platform-health';
import { md5 } from '../extractors/bilibili-wbi';

// 缓存模式版本：B站修复前可能写入串P/脏cid内容；v5 冲掉错分P归属校验缺位期间
// （只验 bvid 验不了同 bvid 下错分P数据）写入的污染条目
export const CACHE_SV = 5;
export const cacheTrusted = (hit: CacheMeta | null, source: string) =>
  !!hit?._vid && (source !== 'bilibili' || hit._sv === CACHE_SV);

// 内容自校验：缓存条目带 _th（生成时字幕的指纹）时，若 transcript store 里当前字幕
// 已是另一份内容（换源/改字幕、或换了同语言不同轨），说明旧总结不属于这份内容——
// 作废重生成。store 无该视频字幕（被淘汰/SW 重启后未回填）时无法判定，按可信处理，
// 保持既有"命中缓存不回源"的快速路径（旧缓存无 _th 同样放行，向后兼容）。
export async function cacheContentMatches(hit: CacheMeta | null, req: VideoRef, storage: KVStore): Promise<boolean> {
  if (!hit?._th) return true;
  const t = await loadTranscript(
    transcriptKey(req.source, req.videoId, req.cid, req.p, trackMark(req.pickedTrack)),
    storage, { videoId: req.videoId, cid: req.cid });
  if (!t?.segments?.length) return true;
  return fingerprintTranscript(t.segments) === hit._th;
}

// —— 缓存身份盐 ——
// 同视频在不同「显式选轨 / 自定义 prompt」下产物不同：不并入键就会互相串命中
// （切了字幕轨仍命中旧轨的总结、改了 prompt 仍命中旧要求的总结）。
// 盐值只允许 \w-——键按 ':' 分段（history.parseKey 锚定首尾），'~' 是 lang 与盐的分隔符
export const promptMark = (s?: string) => (s?.trim() ? `p${md5(s.trim()).slice(0, 8)}` : '');
export const saltOf = (...marks: string[]) => {
  const s = marks.filter(Boolean).join('-').replace(/[^\w-]/g, '');
  return s || undefined;
};
// 总结受 prompt 影响；导图只受语料（轨）影响——不同 key 各自取所需维度
export const sumSalt = (req: VideoRef, settings: Settings) =>
  saltOf(trackMark(req.pickedTrack), promptMark(settings.customPrompt));
export const mmSalt = (req: VideoRef) => saltOf(trackMark(req.pickedTrack));

// Nano 兜底产物的缓存键——总结写读路径都要查（导出/分享不区分生成者）
export const nanoSumKey = (source: string, vid: string, settings: Settings, salt?: string) =>
  cacheKey({ source, videoId: vid, provider: 'nano', model: 'nano', lang: settings.summaryLanguage, salt });

// 定位"该视频最近一条总结"：键身份含 provider/模型/语言/盐多维，逐一拼键会漏
// Nano 兜底键与盐变体——idx:history 索引按 vid 反查最稳；索引缺失时 listHistory
// 内部全表扫描兜底（含早于索引期写入的老条目）
export async function summaryFromHistory(storage: KVStore, vid: string): Promise<(Summary & CacheMeta) | null> {
  try {
    const hit = (await listHistory(storage))
      .filter(e => e.kind === 'sum' && e.vid === vid)
      .sort((a, b) => b.cachedAt - a.cachedAt)[0];
    return hit ? await getCached<Summary & CacheMeta>(hit.key, storage) : null;
  } catch { return null; }
}

// 平台接口健康：记录每次字幕提取的成败（route 用命中的层级/Q&A 的 via），供诊断页
// 展示成功率并在疑似平台改版时告警。fire-and-forget：recordHealth 内部吞异常，绝不影响主流程。
export function recordFetchHealth(storage: KVStore, req: VideoRef, t: TranscriptResult): void {
  const route = req.source === 'youtube' ? (req.capRoute ?? t.via ?? 'page') : (t.via ?? 'subtitle');
  void recordHealth(storage, req.source, route, t.segments.length > 0);
}
export function recordFetchFail(storage: KVStore, req: VideoRef, e: unknown): void {
  if (e instanceof VideoSummaryError && (e.code === 'NO_CAPTIONS' || e.code === 'FETCH_FAILED' || e.code === 'NEED_LOGIN')) {
    void recordHealth(storage, req.source, 'fetch', false);
  }
}
