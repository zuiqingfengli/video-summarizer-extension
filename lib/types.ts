export interface TranscriptSegment { start: number; duration: number; text: string }
export type VideoSource = 'youtube' | 'bilibili';
// YouTube 字幕轨描述：跨 content→SW 消息边界的契约，定义在此避免 extractors↔types 循环依赖
export interface CaptionTrack { baseUrl: string; languageCode: string; kind?: string; name?: string }
export interface VideoRef {
  source: VideoSource; videoId: string; cid?: number; p?: number; title?: string;
  // document.title 原文——B站多 P 视频校验分 P 归属用（title 可能是整稿标题而非分P名）
  pageTitle?: string;
  // 面板用户显式选择的字幕轨——同视频不同轨是不同语料，需并入缓存/转写身份
  pickedTrack?: CaptionTrack;
  // YouTube：字幕在页面上下文内抓取后随请求上行（timedtext 在 SW 无会话会被放空 body）
  segments?: TranscriptSegment[]; trackKind?: 'uploaded' | 'auto'; language?: string;
  capFetchError?: string; // 页面内 timedtext 抓取失败的诊断信息（状态码/响应片段）
  capRoute?: string; // YouTube 字幕命中的提取层级（tt/gt/pot/pot-captured/droid/ios/mweb），供平台健康统计
}
export interface TranscriptResult {
  videoId: string; title: string; trackKind: 'uploaded' | 'auto'; language?: string;
  segments: TranscriptSegment[];
  // B站：回源时实际使用的 cid（req.cid 缺失时已按 view API 解析）——
  // QA 历史等按视频身份建键的场景用它规范化，避免页面侧 cid 提取抖动导致键漂移
  resolvedCid?: number;
  // 提取层级标记（v2/wbi/concl/asr/timedtext…）——调试行溯源用：标题相同但
  // 内容不对时，via 能直接定位是哪一级兜底取错了语料
  via?: string;
  // 字幕内容与标题零命中——B站侧轨数据混错（换源残留/AI轨配错）时的可疑标记，
  // 不阻断使用（标题党视频会误中），但调试行显式告警
  suspicious?: boolean;
  // ASR 部分转写：中途失败（如配额耗尽）时已识别部分仍可用——上层据此不缓存残缺总结
  partial?: boolean;
  coverageSec?: number; // 覆盖到音频的截止秒数
}
export interface Chapter { ts: number; title: string; summary: string }
// verdict：一句话"值不值得看"判定（LLM 可选输出；旧缓存/降级结果可能缺省）
export interface Summary { verdict?: string; tldr: string; keyPoints: string[]; chapters: Chapter[]; rawText?: string }
// 缓存条目顺带写入的展示元数据：历史页不再解析键取标题/URL（键里也没有 title）
// _sv = 缓存模式版本：B站曾因串P/脏cid写错过内容，修复前条目无 _sv，命中即弃
export interface CacheMeta { _title?: string; _source?: string; _vid?: string; _url?: string; _cachedAt?: number; _sv?: number; _th?: string }
// 思维导图节点：跨边界数据契约（SW→面板）。深度≤3、总节点≤30 由 parseMindmapJson 保证
export interface MindmapNode { title: string; children?: MindmapNode[] }
export interface Prompt { system: string; user: string }
export interface LLMProvider {
  id: string;
  isAvailable(): Promise<boolean>;
  complete(p: Prompt): Promise<string>;
  // 可选流式：边收边回调 onDelta，返回完整文本。缺省时上层退回 complete
  stream?(p: Prompt, onDelta: (text: string) => void): Promise<string>;
}
// SW→content 进度/流式推送：面板据此更新骨架屏文案与实时输出
export type ProgressStage = 'transcript' | 'asr' | 'asr_chunk' | 'notes' | 'reduce' | 'stream';
// reqId 是发起方生成的请求级关联号——SPA 换视频后旧请求仍在飞，
// 无 reqId 的 PROGRESS 会跨面板串播（旧视频流式增量灌进新面板）
export interface ProgressInfo { stage: ProgressStage; i?: number; n?: number; delta?: string; reqId?: string }
export type ProgressReporter = (info: ProgressInfo) => void;
export type ProviderMode = 'auto' | 'byok' | 'nano';
export interface Settings {
  providerMode: ProviderMode; endpoint: string; apiKey: string; model: string;
  summaryLanguage: 'zh' | 'en'; panelDefaultOpen: boolean;
  autoSummarize: boolean; // 打开视频页后台预生成总结（不开面板，点开即缓存命中）
  customPrompt: string;     // 附加到最终总结 prompt 的自定义要求（空=不用）
  asrEnabled: boolean;      // 无字幕视频用语音识别兜底（B站音频 → Whisper 兼容端点）
  asrEndpoint: string;      // OpenAI 兼容 /audio/transcriptions 端点（默认 SiliconFlow）
  asrApiKey: string;
  asrModel: string;
  // 问答检索增强：开启后用 embedding 语义检索替代纯 BM25 词法选段（长视频「问后段」更准）
  embedEnabled: boolean;
  embedEndpoint: string;    // OpenAI 兼容 /embeddings 端点（默认 SiliconFlow）
  embedApiKey: string;      // 留空则复用 ASR 的 Key（同一 SiliconFlow 账户）
  embedModel: string;       // 默认 BAAI/bge-m3（免费、1024 维、中文强）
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
