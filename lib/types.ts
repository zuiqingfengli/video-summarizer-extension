export interface TranscriptSegment { start: number; duration: number; text: string }
export type VideoSource = 'youtube' | 'bilibili';
export interface VideoRef {
  source: VideoSource; videoId: string; cid?: number; p?: number; title?: string;
  // YouTube：字幕在页面上下文内抓取后随请求上行（timedtext 在 SW 无会话会被放空 body）
  segments?: TranscriptSegment[]; trackKind?: 'uploaded' | 'auto'; language?: string;
  capFetchError?: string; // 页面内 timedtext 抓取失败的诊断信息（状态码/响应片段）
}
export interface TranscriptResult {
  videoId: string; title: string; trackKind: 'uploaded' | 'auto'; language?: string;
  segments: TranscriptSegment[];
  // B站：回源时实际使用的 cid（req.cid 缺失时已按 view API 解析）——
  // QA 历史等按视频身份建键的场景用它规范化，避免页面侧 cid 提取抖动导致键漂移
  resolvedCid?: number;
}
export interface Chapter { ts: number; title: string; summary: string }
// verdict：一句话"值不值得看"判定（LLM 可选输出；旧缓存/降级结果可能缺省）
export interface Summary { verdict?: string; tldr: string; keyPoints: string[]; chapters: Chapter[]; rawText?: string }
// 缓存条目顺带写入的展示元数据：历史页不再解析键取标题/URL（键里也没有 title）
// _sv = 缓存模式版本：B站曾因串P/脏cid写错过内容，修复前条目无 _sv，命中即弃
export interface CacheMeta { _title?: string; _source?: string; _vid?: string; _url?: string; _cachedAt?: number; _sv?: number }
// 思维导图节点：跨边界数据契约（SW→面板）。深度≤3、总节点≤30 由 parseMindmapJson 保证
export interface MindmapNode { title: string; children?: MindmapNode[] }
export interface Prompt { system: string; user: string }
export interface LLMProvider {
  id: string;
  isAvailable(): Promise<boolean>;
  complete(p: Prompt): Promise<string>;
}
export type ProviderMode = 'auto' | 'byok' | 'nano';
export interface Settings {
  providerMode: ProviderMode; endpoint: string; apiKey: string; model: string;
  summaryLanguage: 'zh' | 'en'; panelDefaultOpen: boolean;
  autoSummarize: boolean; // 打开视频页后台预生成总结（不开面板，点开即缓存命中）
}
export interface KVStore {
  get(key: string | string[] | null): Promise<Record<string, any>>;
  set(items: Record<string, any>): Promise<void>;
  remove(key: string | string[]): Promise<void>;
}
export type ErrorCode = 'NO_CAPTIONS' | 'NEED_LOGIN' | 'NO_PROVIDER' | 'FETCH_FAILED' | 'LLM_FAILED';
export class VideoSummaryError extends Error {
  constructor(public code: ErrorCode, message: string) { super(message); this.name = 'VideoSummaryError'; }
}
