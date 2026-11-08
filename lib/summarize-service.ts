import { browser } from 'wxt/browser';
import type { CacheMeta, KVStore, MindmapNode, ProgressReporter, Settings, Summary, TranscriptResult, TranscriptSegment, VideoRef } from './types';
import { VideoSummaryError } from './types';
import { getSettings } from './settings';
import { cacheKey, getCached, setCached } from './cache';
import { resolveProvider, providerKeyHint } from './llm/router';
import { fetchYouTubeTranscript, type CaptionTrack } from './extractors/youtube';
import { fetchBilibiliTranscript, resolveBilibiliCid, resolveBilibiliPage } from './extractors/bilibili';
import { md5 } from './extractors/bilibili-wbi';
import { transcribeBilibiliAudio } from './asr/bilibili';
import { summarizeTranscript } from './summarize';
import { formatSegments } from './summarize/transcript';
import { fingerprintTranscript } from './content-hash';
import { buildQaPrompt, selectQaContext, queryTerms, bm25Scores } from './summarize/qa-prompt';
import { searchWebDetailed, buildSearchQuery, type SearchHit } from './web-search';
import { generateMindmap } from './summarize/mindmap';
import { buildMarkdown, buildSrt, exportFilename } from './export';
import { shareSummaryToTelegraph } from './share';
import { loadTranscript, putTranscriptFor, transcriptKey, trackMark, videoStoreId } from './transcript-store';
import { videoUrl, recordHistoryEntry, listHistory } from './history';
import { recordHealth } from './platform-health';
import { embedTextsBatched } from './llm/embeddings';
import { chunkSegmentsForEmbedding, selectContextByEmbedding } from './summarize/embed-retrieval';
import { safeSet } from './storage-safe';
import { recordUsage, estimateTokens } from './usage';

export interface SummarizeRequest extends VideoRef {
  regenerate?: boolean;
  tracks?: CaptionTrack[];   // YouTube: content script 已从页面收集
  reqId?: string;            // 面板生成的请求关联号——PROGRESS 回显用，防跨面板串播
}
export type SummarizeResponse =
  | { ok: true; summary: Summary; title?: string; debug?: string; fromCache?: boolean }
  | { ok: false; code: string; message: string };

export interface Deps {
  fetchTranscript: (req: SummarizeRequest, settings: Settings, progress?: ProgressReporter, fetchAudio?: (url: string) => Promise<Blob>) => Promise<TranscriptResult>;
  getSettings: () => Promise<Settings>;
  resolveProvider: typeof resolveProvider;
  storage: Pick<typeof browser.storage.local, 'get' | 'set' | 'remove'>;
  // 页面上下文音频下载：content script 内 fetch，Referer 与 B站播放器完全一致——
  // SW 直连 bilivideo CDN 会被防盗链 403，页面上下文则天然放行
  fetchAudio?: (url: string) => Promise<Blob>;
  // B站 cid/p 规范化（view API 权威解析 + 分P标题校验）——测试可注入恒等实现隔离网络
  canonicalize: <T extends VideoRef>(req: T) => Promise<T>;
  // 可注入的 embedding 批量向量化（测试隔离网络）；默认走设置里的 BYOK /embeddings
  embed?: (texts: string[], settings: Settings) => Promise<number[][]>;
}

// 默认向量化实现：端点/模型取设置，ApiKey 留空则复用 ASR 的 Key（同一账户）
const defaultEmbed: NonNullable<Deps['embed']> = (texts, s) =>
  embedTextsBatched(texts, {
    endpoint: s.embedEndpoint,
    apiKey: s.embedApiKey || s.asrApiKey,
    model: s.embedModel || 'BAAI/bge-m3',
  });

// 模型上下文 token 预算（用于路由：超预算直接分段，避免先发一次注定溢出的全量请求）。
// Nano 走浏览器内置 API、上下文机制不同，返回 null 表示不参与 token 路由（沿用字符+溢出兜底）。
function contextTokenBudget(providerId: string, model: string): number | null {
  if (providerId === 'nano') return null;
  const m = String(model || '').toLowerCase();
  if (m.includes('deepseek')) return 65_536;
  if (m.includes('gpt-4') || m.includes('gpt-5') || m.includes('o1') || m.includes('o3')) return 128_000;
  if (m.includes('claude')) return 200_000;
  if (m.includes('gemini')) return 1_000_000;
  if (m.includes('qwen') || m.includes('glm') || m.includes('moonshot') || m.includes('kimi')) return 131_072;
  return 65_536;
}

// B站身份规范化：req.cid/p 来自页面侧可能脏（SPA 残留/合集分P高亮错位）——
// 先按 view API 权威值（含分P标题校验）重写，再派生缓存键/QA键/音频流 cid，
// 否则"别的分P的总结"会经脏 cid 键碰撞串到当前页、音频也会拉到错的分P
export async function canonicalizeBilibiliRef<T extends VideoRef>(req: T): Promise<T> {
  if (req.source !== 'bilibili') return req;
  try {
    const pg = await resolveBilibiliPage(req.videoId, req.p ?? 1, fetch, req.pageTitle ?? req.title);
    const same = pg.cid === req.cid && pg.p === (req.p ?? 1);
    return same ? req : { ...req, cid: pg.cid, p: pg.p };
  } catch {
    return req; // view API 挂掉不阻塞主流程——退化为页面侧值
  }
}

const ERROR_CODES = new Set(['NO_CAPTIONS', 'NEED_LOGIN', 'NO_PROVIDER', 'FETCH_FAILED', 'LLM_FAILED']);

export const defaultFetchTranscript: Deps['fetchTranscript'] = async (req, settings, progress, fetchAudio) => {
  if (req.source === 'youtube') {
    // 页面上下文已抓好的字幕段优先（timedtext 在 SW 无会话上下文会放空 body）；
    // 缺失时退回 SW 直接按 tracks 回源（测试/其他调用方路径）
    const segments = (req.segments ?? [])
      .map(s => ({ start: Number(s?.start) || 0, duration: Number(s?.duration) || 0, text: String(s?.text ?? '') }))
      .filter(s => s.text);
    if (segments.length) {
      return {
        videoId: req.videoId, title: req.title ?? '', segments,
        trackKind: req.trackKind === 'auto' ? 'auto' : 'uploaded',
        language: req.language,
      };
    }
    try {
      return await fetchYouTubeTranscript(req.videoId, req.title ?? '', req.tracks ?? [], settings.summaryLanguage, fetch, req.pickedTrack);
    } catch (e: any) {
      // 页面侧抓取细节附带上报：定位 timedtext 到底返回了什么
      if (e instanceof VideoSummaryError && req.capFetchError) {
        throw new VideoSummaryError(e.code, `${e.message}（页面抓取: ${req.capFetchError}）`);
      }
      throw e;
    }
  }
  // cid 缺失（页面状态脏/提取失败）时用 view API 按 bvid+p 解析，避免拿错视频字幕
  const cid = req.cid ?? await resolveBilibiliCid(req.videoId, req.p ?? 1);
  try {
    // fetchBilibiliTranscript 内部可能因 bvid 校验失败重新解析 cid——resolvedCid 以返回值为准
    // expectedTitle=页面标题：v2 不返标题字段时错轨检测仍以页标题为锚
    const t = await fetchBilibiliTranscript(
      req.videoId, cid, fetch, req.p ?? 1, req.pickedTrack?.languageCode, req.title ?? req.pageTitle);
    // 轨内容可疑（与标题零命中）且配置了 ASR → 音频是地面真值，转写优先；
    // ASR 失败/未配置仍返回可疑轨（带标记）——有错的字幕也比没有强
    const asrOk = settings.asrEnabled && settings.asrApiKey
      && /^https?:\/\//i.test(String(settings.asrEndpoint ?? '').trim());
    if (t.suspicious && asrOk) {
      try {
        const asr = await transcribeBilibiliAudio(
          req.videoId, req.p ?? 1, settings, fetch, progress, req.pageTitle ?? req.title, fetchAudio);
        return { ...asr, resolvedCid: asr.resolvedCid ?? t.resolvedCid ?? cid };
      } catch { /* 转写失败回落可疑轨 */ }
    }
    return t;
  } catch (e) {
    // 无字幕且配置了 ASR：B站音频流 → Whisper 兼容端点转写兜底（YouTube 音频提取成本高，暂不兜底）
    const noCaps = e instanceof VideoSummaryError && e.code === 'NO_CAPTIONS';
    if (!noCaps || !settings.asrEnabled || !settings.asrApiKey || !settings.asrEndpoint) throw e;
    // 端点非 http(s) 地址时先报错——别下载几十 MB 音频才发现配置无效
    if (!/^https?:\/\//i.test(String(settings.asrEndpoint).trim())) {
      throw new VideoSummaryError('FETCH_FAILED', 'ASR 端点地址无效（需 http(s) 开头）');
    }
    // 注意：cid 可能属于别的视频（字幕路径会内部纠正但抛错时拿不到修正值）——
    // ASR 侧必须自行按 view API 权威解析，不能用这里的入参 cid
    const t = await transcribeBilibiliAudio(req.videoId, req.p ?? 1, settings, fetch, progress, req.pageTitle ?? req.title, fetchAudio);
    return { ...t, resolvedCid: t.resolvedCid ?? cid };
  }
};

// handleSummarize / handleAsk 共用的依赖组装与错误映射
function buildDeps(deps?: Partial<Deps>): Deps {
  return {
    fetchTranscript: deps?.fetchTranscript ?? defaultFetchTranscript,
    getSettings: deps?.getSettings ?? getSettings,
    resolveProvider: deps?.resolveProvider ?? resolveProvider,
    storage: deps?.storage ?? browser.storage.local,
    fetchAudio: deps?.fetchAudio,
    canonicalize: deps?.canonicalize ?? canonicalizeBilibiliRef,
    embed: deps?.embed ?? defaultEmbed,
  };
}
function errorResult(e: any): { ok: false; code: string; message: string } {
  const code = e instanceof VideoSummaryError ? e.code
    : (typeof e?.code === 'string' && ERROR_CODES.has(e.code) ? e.code : 'FETCH_FAILED');
  return { ok: false, code, message: String(e?.message ?? e) };
}

// 缓存模式版本：B站修复前可能写入串P/脏cid内容；v5 冲掉错分P归属校验缺位期间
// （只验 bvid 验不了同 bvid 下错分P数据）写入的污染条目
const CACHE_SV = 5;
const cacheTrusted = (hit: CacheMeta | null, source: string) =>
  !!hit?._vid && (source !== 'bilibili' || hit._sv === CACHE_SV);

// 内容自校验：缓存条目带 _th（生成时字幕的指纹）时，若 transcript store 里当前字幕
// 已是另一份内容（换源/改字幕、或换了同语言不同轨），说明旧总结不属于这份内容——
// 作废重生成。store 无该视频字幕（被淘汰/SW 重启后未回填）时无法判定，按可信处理，
// 保持既有"命中缓存不回源"的快速路径（旧缓存无 _th 同样放行，向后兼容）。
async function cacheContentMatches(hit: CacheMeta | null, req: SummarizeRequest, storage: KVStore): Promise<boolean> {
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
const promptMark = (s?: string) => (s?.trim() ? `p${md5(s.trim()).slice(0, 8)}` : '');
const saltOf = (...marks: string[]) => {
  const s = marks.filter(Boolean).join('-').replace(/[^\w-]/g, '');
  return s || undefined;
};
// 总结受 prompt 影响；导图只受语料（轨）影响——不同 key 各自取所需维度
const sumSalt = (req: VideoRef, settings: Settings) =>
  saltOf(trackMark(req.pickedTrack), promptMark(settings.customPrompt));
const mmSalt = (req: VideoRef) => saltOf(trackMark(req.pickedTrack));

// Nano 兜底产物的缓存键——总结写读路径都要查（导出/分享不区分生成者）
const nanoSumKey = (source: string, vid: string, settings: Settings, salt?: string) =>
  cacheKey({ source, videoId: vid, provider: 'nano', model: 'nano', lang: settings.summaryLanguage, salt });

// 定位"该视频最近一条总结"：键身份含 provider/模型/语言/盐多维，逐一拼键会漏
// Nano 兜底键与盐变体——idx:history 索引按 vid 反查最稳；索引缺失时 listHistory
// 内部全表扫描兜底（含早于索引期写入的老条目）
async function summaryFromHistory(storage: KVStore, vid: string): Promise<(Summary & CacheMeta) | null> {
  try {
    const hit = (await listHistory(storage))
      .filter(e => e.kind === 'sum' && e.vid === vid)
      .sort((a, b) => b.cachedAt - a.cachedAt)[0];
    return hit ? await getCached<Summary & CacheMeta>(hit.key, storage) : null;
  } catch { return null; }
}

// 平台接口健康：记录每次字幕提取的成败（route 用命中的层级/Q&A 的 via），供诊断页
// 展示成功率并在疑似平台改版时告警。fire-and-forget：recordHealth 内部吞异常，绝不影响主流程。
function recordFetchHealth(storage: KVStore, req: VideoRef, t: TranscriptResult): void {
  const route = req.source === 'youtube' ? (req.capRoute ?? t.via ?? 'page') : (t.via ?? 'subtitle');
  void recordHealth(storage, req.source, route, t.segments.length > 0);
}
function recordFetchFail(storage: KVStore, req: VideoRef, e: unknown): void {
  if (e instanceof VideoSummaryError && (e.code === 'NO_CAPTIONS' || e.code === 'FETCH_FAILED' || e.code === 'NEED_LOGIN')) {
    void recordHealth(storage, req.source, 'fetch', false);
  }
}

export async function handleSummarize(req: SummarizeRequest, deps?: Partial<Deps>, progress?: ProgressReporter): Promise<SummarizeResponse> {
  const d = buildDeps(deps);
  try {
    req = await d.canonicalize(req);
    const settings = await d.getSettings();
    // 缓存键身份从 settings 推导，不探测 provider——缓存命中不应依赖 provider 存活
    const hint = providerKeyHint(settings);
    // B站多 P 视频共享 bvid，cid 必须并入缓存键，否则分 P 互相串缓存
    const vid = videoStoreId(req.source, req.videoId, req.cid, req.p);
    const salt = sumSalt(req, settings);
    const key = cacheKey({
      source: req.source, videoId: vid,
      provider: hint.provider, model: hint.model, lang: settings.summaryLanguage, salt,
    });
    if (!req.regenerate) {
      const hit = await getCached<Summary & CacheMeta>(key, d.storage);
      // 无 _vid/_sv 元数据的旧缓存可能由脏构建写入串P内容，删除后按 miss 重新生成；
      // 内容指纹不符（同视频换源/改字幕，store 里已是另一份字幕）同样作废重生成
      if (hit && !cacheTrusted(hit, req.source)) {
        await d.storage.remove(key).catch(() => {});
      } else if (hit && (await cacheContentMatches(hit, req, d.storage))) {
        return { ok: true, summary: hit, title: req.title ?? hit._title, debug: `cache:${key}`, fromCache: true };
      } else if (hit) {
        await d.storage.remove(key).catch(() => {});
      }
    }
    const provider = await d.resolveProvider(settings);
    // 实际 provider 可能 ≠ hint 推导（auto 模式 BYOK 当机→Nano 兜底）——写入键锚定
    // 真实生成者：Nano 产的进 nano 键而非 byok 键，否则 BYOK 恢复后仍命中键下的
    // 低质量结果无法自愈。若此前兜底已写过 nano 键，此处直接复用不重复生成
    const writeId = provider.id === 'nano' ? { provider: 'nano', model: 'nano' } : hint;
    const writeKey = writeId === hint ? key : cacheKey({
      source: req.source, videoId: vid,
      provider: writeId.provider, model: writeId.model, lang: settings.summaryLanguage, salt,
    });
    if (!req.regenerate && writeKey !== key) {
      const alt = await getCached<Summary & CacheMeta>(writeKey, d.storage);
      if (alt && cacheTrusted(alt, req.source) && (await cacheContentMatches(alt, req, d.storage))) {
        return { ok: true, summary: alt, title: req.title ?? alt._title, debug: `cache:${writeKey}`, fromCache: true };
      }
    }
    progress?.({ stage: 'transcript' });
    const transcript = await d.fetchTranscript(req, settings, progress, d.fetchAudio);
    recordFetchHealth(d.storage, req, transcript);
    const tokenBudget = contextTokenBudget(provider.id, writeId.model);
    const summary = await summarizeTranscript(provider, transcript, settings.summaryLanguage,
      tokenBudget ? { singleCallMaxTokens: Math.floor(tokenBudget * 0.9) } : {}, {
      customPrompt: settings.customPrompt,
      onProgress: progress,
      onDelta: progress ? delta => progress({ stage: 'stream', delta }) : undefined,
    });
    // transcript 存入 store（内存 + storage 写穿）供问答/导出/导图复用；
    // 键锚定 resolvedCid（fetch 纠错后的权威值）——脏 cid 键写不进错内容
    // （缓存命中路径不 fetch，也就无 transcript 可写）
    putTranscriptFor(req.source, req, transcript, d.storage);
    // 降级结果（rawText）可能是瞬时故障导致，不缓存——下次打开应重试
    // ASR 部分转写同理不缓存——配额恢复后重试应拿全量而非命中残缺结果
    // 可疑转写（错轨内容）产出的总结同样不缓存——避免坏运程结果被 sum: 键粘住
    // setCached 失败（配额满/序列化错误）不应把成功结果变成报错
    const title = transcript.title || req.title;
    if (!summary.rawText && !transcript.partial && !transcript.suspicious) {
      // 顺带写展示元数据：历史页按 _title/_url 渲染，不从键反推；
      // 成功后登记 idx:history 索引（listHistory 不再全表扫）
      await setCached(writeKey, {
        ...summary, _title: title, _source: req.source, _vid: vid,
        _url: videoUrl(req.source, req.videoId, req.p), _sv: CACHE_SV,
        _th: fingerprintTranscript(transcript.segments),
      }, d.storage)
        .then(() => recordHistoryEntry({
          key: writeKey, kind: 'sum', title: title ?? vid, source: req.source, vid,
          url: videoUrl(req.source, req.videoId, req.p),
          provider: writeId.provider, model: writeId.model, lang: settings.summaryLanguage,
          cachedAt: Date.now(),
        }, d.storage))
        .catch(() => {});
    }
    // 用量统计（估算）：真实计费以服务商账单为准；统计失败不影响结果
    await recordUsage(d.storage, {
      at: Date.now(), kind: 'summarize', source: req.source,
      provider: provider.id, model: writeId.model,
      inChars: transcript.segments.reduce((n, s) => n + s.text.length, 0) + (settings.customPrompt?.length ?? 0),
      outChars: JSON.stringify(summary).length,
      estTokens: estimateTokens(formatSegments(transcript.segments)) + estimateTokens(JSON.stringify(summary)),
    });
    // transcript.title 是服务端返回的标题（B站为 player/v2 数据）——若真拿错视频会暴露；
    // 为空时退回请求携带的页面标题
    // 附带字幕归属视频标题——若与页面标题不符说明拿错视频/分P，一眼可诊断
    const part = transcript.partial ? ` | ⚠仅前${Math.round((transcript.coverageSec ?? 0) / 60)}分钟` : '';
    const debug = `req cid=${req.cid ?? 'viewAPI'} p=${req.p ?? 1} | vid=${req.videoId} | ${transcript.trackKind}${transcript.via ? `@${transcript.via}` : ''}/${transcript.language ?? '-'} ${transcript.segments.length}段${part} | c${transcript.resolvedCid ?? '-'}「${transcript.title?.slice(0, 18) || '-'}」${transcript.suspicious ? ' | ⚠字幕与标题零命中·疑错轨' : ''}`;
    return { ok: true, summary, title, debug };
  } catch (e: any) {
    recordFetchFail(d.storage, req, e);
    return errorResult(e);
  }
}

export interface AskRequest extends VideoRef {
  tracks?: CaptionTrack[];
  question: string;
  web?: boolean; // 面板「联网」开关：先搜 Bing 再把结果编号注入问答 prompt
}
export type AskResponse =
  | { ok: true; answer: string; sources?: SearchHit[] }
  | { ok: false; code: string; message: string };

// 超过此长度不再把全量字幕塞进 context（P2 简化：截断而非 chunk 检索）
const QA_CONTEXT_MAX = 50_000;
const TRUNCATED_MARK = { zh: '\n…[后续内容已截断]', en: '\n…[remaining transcript truncated]' };

export async function handleAsk(req: AskRequest, deps?: Partial<Deps>): Promise<AskResponse> {
  if (typeof req?.question !== 'string' || !req.question.trim()) {
    return { ok: false, code: 'FETCH_FAILED', message: '问题为空' };
  }
  const d = buildDeps(deps);
  try {
    req = await d.canonicalize(req);
    const settings = await d.getSettings();
    // 联网开关：与字幕加载并行——搜索失败/无结果静默退化为纯字幕问答，不阻塞回答。
    // 查询即用户输入原文（不掺标题——标题噪声词会劫持搜索主题）
    const searchP = req.web
      ? searchWebDetailed(buildSearchQuery(req.question), settings.summaryLanguage).catch(() => ({
          hits: [] as SearchHit[],
          via: 'none' as const,
          errors: [],
        }))
      : null;
    // store miss 时用请求携带的 payload（source/videoId/cid/tracks）回源——SW 重启后自动恢复。
    // 键带选轨标记：切轨后的问答/字幕应基于新轨语料，不命中旧轨转写
    const tm = trackMark(req.pickedTrack);
    const key = transcriptKey(req.source, req.videoId, req.cid, req.p, tm);
    let transcript = await loadTranscript(key, d.storage, { videoId: req.videoId, cid: req.cid });
    if (!transcript) {
      transcript = await d.fetchTranscript(req, settings, undefined, d.fetchAudio);
      // 空结果不写入 store——否则重试路径不再回源
      if (transcript.segments.length) putTranscriptFor(req.source, req, transcript, d.storage);
    }
    if (!transcript.segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
    const detail = searchP ? await searchP : null;
    const sources = detail ? detail.hits : [];
    if (req.web && detail)
      void recordHealth(d.storage, 'websearch', detail.via === 'none' ? 'bing' : detail.via, sources.length > 0);
    // 相关性选段：开启 embedding 时走向量检索（同义/改写更准），失败自动退回 BM25；
    // 两者都在超限时按问题相关性挑段而非砍尾——「问的是后半段」类问题不再丢内容
    const marker = TRUNCATED_MARK[settings.summaryLanguage];
    let context: string;
    if (settings.embedEnabled) {
      try {
        context = await buildEmbeddingQaContext(transcript.segments, req.question, settings, d);
      } catch {
        // 向量检索任何失败（无 Key/网络/响应异常）都退回 BM25，问答主流程不受影响
        context = selectQaContext(formatSegments(transcript.segments), req.question, QA_CONTEXT_MAX, marker);
      }
    } else {
      context = selectQaContext(formatSegments(transcript.segments), req.question, QA_CONTEXT_MAX, marker);
    }
    // QA 历史键（写读共用）：cid 用 transcript.resolvedCid 规范化——页面侧 cid
    // 提取抖动（有/无）会产生不同键形，写读必须锚定同一权威值
    // qa: 历史键不缀轨标记——问答历史按视频归档，切轨不应看不到此前的提问记录
    const canonicalCid = req.source === 'bilibili' ? (transcript.resolvedCid ?? req.cid) : req.cid;
    const qaKey = `qa:${transcriptKey(req.source, req.videoId, canonicalCid, req.p)}`;
    // 多轮上下文：最近几轮问答注入 prompt——「为什么」「展开说说」类追问才有前情
    const history = await recentQa(d.storage, qaKey);
    const provider = await d.resolveProvider(settings);
    const answer = await provider.complete(buildQaPrompt(context, req.question, settings.summaryLanguage, { sources, history, title: req.title }));
    // QA 历史持久化（仅成功回答）：面板重开可回放——竞品拿来当卖点，成本一行
    // 必须 await：sendResponse 后 SW 可能被挂起，游离 promise 里的写入会丢
    await appendQaHistory(d.storage, qaKey, req.question.trim(), answer, sources);
    await recordUsage(d.storage, {
      at: Date.now(), kind: 'ask', source: req.source,
      provider: provider.id,
      inChars: context.length + req.question.length,
      outChars: answer.length,
      estTokens: estimateTokens(context) + estimateTokens(answer),
    });
    return { ok: true, answer, sources };
  } catch (e: any) {
    return errorResult(e);
  }
}

// 向量检索上下文：两阶段——先用 BM25 对「整块」打分挑 top-K 候选，再只对候选块向量化
// （长视频从「首问全量 200 块 ≈ 13 次请求」降到「≈ K/16 次」）。块向量按「转写指纹+模型」
// 以 块下标→向量 的稀疏映射缓存（已申请 unlimitedStorage），跨问题只补新命中的候选块。
const EMBED_SHORTLIST = 40;
async function buildEmbeddingQaContext(
  segments: TranscriptSegment[], question: string, settings: Settings, d: Deps,
): Promise<string> {
  const chunks = chunkSegmentsForEmbedding(segments);
  if (!chunks.length) return '';
  const embed = d.embed ?? defaultEmbed;
  const model = settings.embedModel || 'BAAI/bge-m3';
  const cacheKey = `qemb:${model}:${fingerprintTranscript(segments)}`;
  const marker = TRUNCATED_MARK[settings.summaryLanguage];

  // 阶段一：BM25（块级）预筛 top-K。问题无可分词/全 0 命中时退化为前 K 块（保召回）
  const terms = queryTerms(question);
  const K = Math.min(chunks.length, EMBED_SHORTLIST);
  let shortlist: number[];
  if (chunks.length <= K) {
    shortlist = chunks.map((_, i) => i);
  } else {
    const scores = bm25Scores(chunks.map(c => c.text), terms);
    shortlist = scores
      .map((s, i) => ({ s, i }))
      .filter(x => x.s > 0)
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .slice(0, K)
      .map(x => x.i)
      .sort((a, b) => a - b);
    if (!shortlist.length) shortlist = chunks.map((_, i) => i).slice(0, K);
  }

  // 读稀疏向量缓存（兼容旧的 vectors:number[][] 全量形态）
  const cached: Record<number, number[]> = {};
  try {
    const rec = (await d.storage.get(cacheKey))?.[cacheKey] as
      { vectors?: number[][]; vecs?: Record<string, number[]>; n?: number; model?: string } | undefined;
    if (rec && rec.model === model && rec.n === chunks.length) {
      if (Array.isArray(rec.vectors)) {
        rec.vectors.forEach((v, i) => { if (Array.isArray(v) && v.length) cached[i] = v; });
      } else if (rec.vecs && typeof rec.vecs === 'object') {
        for (const [k, v] of Object.entries(rec.vecs)) if (Array.isArray(v) && v.length) cached[Number(k)] = v;
      }
    }
  } catch { /* 缓存读取失败忽略，重算即可 */ }

  const missing = shortlist.filter(i => !cached[i]);
  // 问题 + 缺失候选块一次性批量向量化（一次请求搞定，不再「块一次、问题一次」）
  const vecs = await embed([question, ...missing.map(i => chunks[i].text)], settings);
  if (!Array.isArray(vecs) || vecs.length !== missing.length + 1) throw new Error('embedding 数量不匹配');
  const queryVec = vecs[0];
  missing.forEach((i, k) => { cached[i] = vecs[k + 1]; });
  if (missing.length) {
    // 缓存失败不影响本次检索（safeSet 内部吞配额错）
    await safeSet(d.storage, { [cacheKey]: { vecs: cached, n: chunks.length, model, _cachedAt: Date.now() } });
  }
  if (!Array.isArray(queryVec)) throw new Error('embedding 问题向量为空');

  const selChunks = shortlist.map(i => chunks[i]);
  const selVecs = shortlist.map(i => cached[i]);
  let out = selectContextByEmbedding({
    chunks: selChunks, queryVec, chunkVecs: selVecs, maxChars: QA_CONTEXT_MAX, marker,
  });
  // 候选外还有块被整体略过时也要标注截断（避免让模型以为看到了全部字幕）
  if (shortlist.length < chunks.length && !out.includes(marker)) out += marker;
  return out;
}

const QA_HISTORY_MAX = 50;    // 单视频问答历史上限，防爆 storage.local 配额
const QA_VIDEOS_MAX = 80;     // 有问答历史的视频数上限——qa: 已移出缓存清理口径，另设闸防跨视频堆积
const QA_CTX_MAX = 4;         // 注入 prompt 的历史轮数（再多浪费 context 收益递减）
const qaPruneAt = new WeakMap<KVStore, number>(); // 治理节流：60s 内最多全扫一次

// 多轮上下文：读本视频最近 N 轮问答。截断长度控制 context 膨胀——
// 历史是辅助指代消解，不该喧宾夺主
async function recentQa(storage: KVStore, key: string): Promise<{ q: string; a: string }[]> {
  try {
    const rec = (await storage.get(key))?.[key] as { entries?: { q?: string; a?: string }[] } | undefined;
    const entries = Array.isArray(rec?.entries) ? rec!.entries! : [];
    return entries.slice(-QA_CTX_MAX)
      .map(e => ({ q: String(e?.q ?? '').slice(0, 200), a: String(e?.a ?? '').slice(0, 400) }))
      .filter(e => e.q && e.a);
  } catch { return []; }
}

async function appendQaHistory(storage: KVStore, key: string, q: string, a: string, s?: SearchHit[]) {
  try {
    const rec = (await storage.get(key))?.[key] as { entries?: { q: string; a: string; t: number; s?: SearchHit[] }[] } | undefined;
    const entries = Array.isArray(rec?.entries) ? rec!.entries! : [];
    entries.push({ q, a, t: Date.now(), ...(s?.length ? { s } : {}) });
    if (entries.length > QA_HISTORY_MAX) entries.splice(0, entries.length - QA_HISTORY_MAX);
    await storage.set({ [key]: { entries, _cachedAt: Date.now() } });
    // 顺带节流治理：qa: 不属于"缓存"（CLEAR_CACHE 已摘出），跨视频数量另设上限，
    // 超限删最旧记录——60s 节流避免每次问答都全表扫描
    const now = Date.now();
    if (now - (qaPruneAt.get(storage) ?? 0) > 60_000) {
      qaPruneAt.set(storage, now);
      const all = await storage.get(null);
      const recs = Object.entries(all)
        .filter(([k, v]) => k.startsWith('qa:') && typeof (v as any)?._cachedAt === 'number');
      if (recs.length > QA_VIDEOS_MAX) {
        recs.sort((a2, b2) => (b2[1] as any)._cachedAt - (a2[1] as any)._cachedAt);
        await storage.remove(recs.slice(QA_VIDEOS_MAX).map(([k]) => k)).catch(() => {});
      }
    }
  } catch { /* 历史写入失败不影响问答结果 */ }
}

export type QaHistoryResponse =
  | { ok: true; entries: { q: string; a: string; s?: SearchHit[] }[] }
  | { ok: false; code: string; message: string };

// 面板问答 tab 首次激活时回放历史。
// cid 抖动会产生两种键形（BV1-c123 / BV1-p1）——候选键全覆盖 + cid 缺失时解析权威值再试
export async function handleGetQaHistory(req: VideoRef, deps?: Partial<Deps>): Promise<QaHistoryResponse> {
  const d = buildDeps(deps);
  try {
    req = await d.canonicalize(req);
    const keys = [`qa:${transcriptKey(req.source, req.videoId, req.cid, req.p)}`];
    if (req.source === 'bilibili') {
      const alt = `qa:${transcriptKey(req.source, req.videoId, undefined, req.p)}`;
      if (alt !== keys[0]) keys.push(alt); // cid 在/不在的两种键形都试
    }
    const recs = await d.storage.get(keys);
    let rec = keys.map(k => recs[k] as { entries?: unknown } | undefined)
      .find(r => Array.isArray(r?.entries));
    // cid 缺失且候选全空：历史可能写在带 cid 的键下——按 view API 权威解析再试一次
    if (!rec && req.source === 'bilibili' && !req.cid) {
      try {
        const cid = await resolveBilibiliCid(req.videoId, req.p ?? 1);
        const k = `qa:${transcriptKey(req.source, req.videoId, cid, req.p)}`;
        rec = (await d.storage.get(k))?.[k] as { entries?: unknown } | undefined;
      } catch { /* 解析失败就当无历史 */ }
    }
    const entries = Array.isArray(rec?.entries) ? rec.entries : [];
    // 历史里的 sources 也是外部内容——回放前过滤到 http(s) 链接才下发给面板渲染
    const cleanSrc = (e: any): SearchHit[] | undefined => {
      if (!Array.isArray(e?.s)) return undefined;
      const s = e.s.filter((x: any) => x && typeof x.title === 'string' && /^https?:/i.test(String(x.url ?? '')))
        .map((x: any) => ({ title: String(x.title).slice(0, 200), url: String(x.url), snippet: String(x.snippet ?? '').slice(0, 300) }));
      return s.length ? s : undefined;
    };
    return { ok: true, entries: entries.map((e: any) => ({ q: String(e?.q ?? ''), a: String(e?.a ?? ''), s: cleanSrc(e) })).filter((e: any) => e.q || e.a) };
  } catch (e: any) {
    return errorResult(e);
  }
}

export type TranscriptViewResponse =
  | { ok: true; segments: TranscriptSegment[]; title: string; trackKind: string; language?: string; debug?: string }
  | { ok: false; code: string; message: string };

// 面板「字幕」tab 三级获取：store → 请求携带（YouTube 页面侧已抓）→ 回源；
// 拿到即写回 store，顺带为导图/问答预热
export async function handleGetTranscript(req: VideoRef, deps?: Partial<Deps>): Promise<TranscriptViewResponse> {
  const d = buildDeps(deps);
  try {
    req = await d.canonicalize(req);
    const settings = await d.getSettings();
    const tkey = transcriptKey(req.source, req.videoId, req.cid, req.p, trackMark(req.pickedTrack));
    let t = await loadTranscript(tkey, d.storage, { videoId: req.videoId, cid: req.cid });
    if (!t) {
      if (req.segments?.length) {
        t = {
          videoId: req.videoId, title: req.title ?? '',
          trackKind: req.trackKind ?? 'auto', language: req.language,
          segments: req.segments,
        };
        putTranscriptFor(req.source, req, t, d.storage);
      } else {
        t = await d.fetchTranscript(req as SummarizeRequest, settings, undefined, d.fetchAudio);
        if (t.segments.length) putTranscriptFor(req.source, req, t, d.storage);
      }
    }
    if (!t.segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
    // 溯源行：字幕归属 cid + 服务端标题 + 段数——内容再不对时一眼可辨是
    // 键串了还是数据本身就错
    const debug = `p${req.p ?? 1} c${t.resolvedCid ?? req.cid ?? '-'}「${(t.title || '').slice(0, 18) || '-'}」${t.segments.length}段 ${t.trackKind}${t.via ? `@${t.via}` : ''}/${t.language ?? '-'}${t.suspicious ? ' ⚠字幕与标题零命中·疑错轨' : ''}`;
    return { ok: true, segments: t.segments, title: t.title || req.title || '', trackKind: t.trackKind, language: t.language, debug };
  } catch (e: any) {
    return errorResult(e);
  }
}

export interface MindmapRequest extends VideoRef {
  tracks?: CaptionTrack[];
}
export type MindmapResponse =
  | { ok: true; mindmap: MindmapNode; fromCache?: boolean }
  | { ok: false; code: string; message: string };

export async function handleMindmap(req: MindmapRequest, deps?: Partial<Deps>): Promise<MindmapResponse> {
  const d = buildDeps(deps);
  try {
    req = await d.canonicalize(req);
    const settings = await d.getSettings();
    const lang = settings.summaryLanguage;
    // 导图缓存：前缀 'mm' 与总结缓存（'sum'）隔离，身份推导方式相同
    const hint = providerKeyHint(settings);
    const vid = videoStoreId(req.source, req.videoId, req.cid, req.p);
    const salt = mmSalt(req);
    const key = cacheKey({
      source: req.source, videoId: vid,
      provider: hint.provider, model: hint.model, lang, salt,
    }, 'mm');
    const hit = await getCached<MindmapNode & CacheMeta>(key, d.storage);
    // 同总结缓存：无 _vid/_sv 元数据的旧条目不可信
    if (hit && !cacheTrusted(hit, req.source)) await d.storage.remove(key).catch(() => {});
    else if (hit) return { ok: true, mindmap: hit, fromCache: true };
    const mmMeta = {
      _title: req.title, _source: req.source, _vid: vid,
      _url: videoUrl(req.source, req.videoId, req.p), _sv: CACHE_SV,
    };
    // transcript 与 handleAsk 同策略：store hit 直接用，miss 回源并写回 store
    const tkey = transcriptKey(req.source, req.videoId, req.cid, req.p, trackMark(req.pickedTrack));
    let transcript = await loadTranscript(tkey, d.storage, { videoId: req.videoId, cid: req.cid });
    if (!transcript) {
      transcript = await d.fetchTranscript(req, settings, undefined, d.fetchAudio);
      if (transcript.segments.length) putTranscriptFor(req.source, req, transcript, d.storage);
    }
    if (!transcript.segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
    let context = formatSegments(transcript.segments);
    if (context.length > QA_CONTEXT_MAX) {
      context = context.slice(0, QA_CONTEXT_MAX) + TRUNCATED_MARK[lang];
    }
    const provider = await d.resolveProvider(settings);
    // 与总结同口径：写键锚定实际 provider——Nano 兜底产物进 nano 键，
    // 不钉死在 hint 推导的 byok 键下；若 Nano 键已有可信条目直接复用
    const writeId = provider.id === 'nano' ? { provider: 'nano', model: 'nano' } : hint;
    const writeKey = writeId === hint ? key : cacheKey({
      source: req.source, videoId: vid,
      provider: writeId.provider, model: writeId.model, lang, salt,
    }, 'mm');
    if (writeKey !== key) {
      const alt = await getCached<MindmapNode & CacheMeta>(writeKey, d.storage);
      if (alt && cacheTrusted(alt, req.source)) return { ok: true, mindmap: alt, fromCache: true };
    }
    const mindmap = await generateMindmap(provider, context, lang);
    // setCached 失败不应把成功结果变成报错；顺带写展示元数据供历史页。
    // 与总结同策略：ASR 部分转写产的导图不缓存——重试应拿全量而非命中残缺
    if (!transcript.partial) {
      await setCached(writeKey, { ...mindmap, ...mmMeta }, d.storage)
        .then(() => recordHistoryEntry({
          key: writeKey, kind: 'mm', title: req.title ?? vid, source: req.source, vid,
          url: videoUrl(req.source, req.videoId, req.p),
          provider: writeId.provider, model: writeId.model, lang,
          cachedAt: Date.now(),
        }, d.storage))
        .catch(() => {});
    }
    await recordUsage(d.storage, {
      at: Date.now(), kind: 'mindmap', source: req.source,
      provider: provider.id, model: writeId.model,
      inChars: context.length, outChars: JSON.stringify(mindmap).length,
      estTokens: estimateTokens(context) + estimateTokens(JSON.stringify(mindmap)),
    });
    return { ok: true, mindmap };
  } catch (e: any) {
    return errorResult(e);
  }
}

export interface ExportRequest extends VideoRef {
  tracks?: CaptionTrack[];
  kind: 'md' | 'srt';
}
export type ExportResponse =
  | { ok: true; filename: string; content: string }
  | { ok: false; code: string; message: string };

export async function handleExport(req: ExportRequest, deps?: Partial<Deps>): Promise<ExportResponse> {
  // 运行期校验：消息来自面板，TS 类型不代表真实 payload
  if (req?.kind !== 'md' && req?.kind !== 'srt') {
    return { ok: false, code: 'FETCH_FAILED', message: '未知导出类型' };
  }
  const d = buildDeps(deps);
  try {
    req = await d.canonicalize(req);
    const settings = await d.getSettings();
    // B站分 P 文件名并入 cid，与缓存键 vid 推导一致
    const vid = videoStoreId(req.source, req.videoId, req.cid, req.p);
    if (req.kind === 'srt') {
      // transcript：store hit 直接用，miss 回源并写回 store（导出不调 LLM）
      const tkey = transcriptKey(req.source, req.videoId, req.cid, req.p, trackMark(req.pickedTrack));
      let transcript = await loadTranscript(tkey, d.storage, { videoId: req.videoId, cid: req.cid });
      if (!transcript) {
        transcript = await d.fetchTranscript(req, settings, undefined, d.fetchAudio);
        if (transcript.segments.length) putTranscriptFor(req.source, req, transcript, d.storage);
      }
      if (!transcript.segments.length) throw new VideoSummaryError('NO_CAPTIONS', '字幕内容为空');
      return { ok: true, filename: exportFilename(vid, 'srt', req.title || transcript.title), content: buildSrt(transcript.segments) };
    }
    // md：P2 简化——只导出已生成的总结，不现场调 LLM，也不依赖 transcript
    // （总结已缓存时，字幕回源失败不该阻断导出）。
    // 键身份含 provider/模型/语言/盐多维，先走 idx:history 按 vid 反查最近一条
    // （覆盖 Nano 兜底键与盐变体），索引未命中再退回按当前设置推导的键
    let summary = await summaryFromHistory(d.storage, vid);
    if (!summary) {
      const hint = providerKeyHint(settings);
      const salt = sumSalt(req, settings);
      const key = cacheKey({
        source: req.source, videoId: vid,
        provider: hint.provider, model: hint.model, lang: settings.summaryLanguage, salt,
      });
      summary = await getCached<Summary & CacheMeta>(key, d.storage);
      if (!summary && key !== nanoSumKey(req.source, vid, settings, salt)) {
        summary = await getCached<Summary & CacheMeta>(nanoSumKey(req.source, vid, settings, salt), d.storage);
      }
    }
    // 无 _vid/_sv 元数据的旧缓存不可信（可能串P），要求重新生成
    if (!cacheTrusted(summary, req.source)) return { ok: false, code: 'FETCH_FAILED', message: '请先生成总结' };
    const url = summary!._url || videoUrl(req.source, req.videoId, req.p);
    const title = req.title || summary!._title
      || (await loadTranscript(transcriptKey(req.source, req.videoId, req.cid, req.p, trackMark(req.pickedTrack)), d.storage,
        { videoId: req.videoId, cid: req.cid }))?.title
      || req.videoId;
    return { ok: true, filename: exportFilename(vid, 'md', title), content: buildMarkdown(summary!, { title, url }) };
  } catch (e: any) {
    return errorResult(e);
  }
}

export interface ShareRequest extends VideoRef {}
export type ShareResponse =
  | { ok: true; url: string }
  | { ok: false; code: string; message: string };

// 分享：复用已缓存的总结发布 Telegraph 匿名页——不上传 transcript，不含 provider/key 信息
export async function handleShare(req: ShareRequest, deps?: Partial<Deps>): Promise<ShareResponse> {
  const d = buildDeps(deps);
  try {
    req = await d.canonicalize(req);
    const settings = await d.getSettings();
    // 与导出同策略：先按 idx:history 反查该视频最近一条总结（覆盖盐变体/Nano 兜底键），
    // 再退回当前设置推导的键
    const vid = videoStoreId(req.source, req.videoId, req.cid, req.p);
    let summary = await summaryFromHistory(d.storage, vid);
    if (!summary) {
      const hint = providerKeyHint(settings);
      const salt = sumSalt(req, settings);
      const key = cacheKey({
        source: req.source, videoId: vid,
        provider: hint.provider, model: hint.model, lang: settings.summaryLanguage, salt,
      });
      summary = await getCached<Summary & CacheMeta>(key, d.storage);
      if (!summary && key !== nanoSumKey(req.source, vid, settings, salt)) {
        summary = await getCached<Summary & CacheMeta>(nanoSumKey(req.source, vid, settings, salt), d.storage);
      }
    }
    if (!cacheTrusted(summary, req.source)) return { ok: false, code: 'FETCH_FAILED', message: '请先生成总结' };
    const url = summary!._url || videoUrl(req.source, req.videoId, req.p);
    const title = req.title || summary!._title || req.videoId;
    const link = await shareSummaryToTelegraph(summary!, title, url, d.storage);
    return { ok: true, url: link };
  } catch (e: any) {
    return errorResult(e);
  }
}
