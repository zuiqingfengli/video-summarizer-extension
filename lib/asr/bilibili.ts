import type { ProgressReporter, Settings, TranscriptResult, TranscriptSegment } from '../types';
import { VideoSummaryError } from '../types';
import { resolveBilibiliPage } from '../extractors/bilibili';
import { fetchWbiPlayurlData } from '../extractors/bilibili-wbi';
import { retryAfterMs, sleep } from '../http';

// Groq Whisper 单请求上限 25MB；低码率音频 ~0.5-1MB/分钟，留 1MB 余量
export const ASR_MAX_BYTES = 24 * 1024 * 1024;
// 无时间戳端点（SiliconFlow 对所有模型只回 {text}）的细切粒度：
// ~2MB ≈ 64kbps 音轨约 4 分钟一片，每片起始边界 = 真实时间锚点
export const ASR_FINE_BYTES = 2 * 1024 * 1024;

// platform 必须 pc——html5 返回的是 durl 渐进 MP4（含视频流，体积大），
// pc 才给 DASH 音频流；fnval=4048 声明全格式，个别视频缺 dash 时退到 16 再试
const PLAYURL_VARIANTS = [
  'fnval=4048&platform=pc',
  'fnval=4048&platform=pc&fourk=1',
  'fnval=16&platform=pc',
  'fnval=16',
];

interface PlayurlData { audioUrls: string[]; durationSec: number; cid?: number; keys: string }

// 单个音频条目的全部候选地址：baseUrl + backupUrl 镜像（不同镜像防盗链宽严不一，
// 首个 403 不等于都不可用，逐个试）；http 归一为 https（签名参数 http/https 通用）
function audioUrlsOf(a: any): string[] {
  const raw = [a?.baseUrl, a?.base_url, ...(Array.isArray(a?.backupUrl) ? a.backupUrl : []), ...(Array.isArray(a?.backup_url) ? a.backup_url : [])];
  return [...new Set(
    raw.filter(u => typeof u === 'string' && u)
      .map(u => (u as string).startsWith('//') ? `https:${u}` : String(u).replace(/^http:\/\//, 'https://')),
  )];
}

function pickAudio(data: any): PlayurlData {
  const durationSec = Number(data?.timelength) / 1000 || Number(data?.dash?.duration) || 0;
  // 音频可能藏在三处：常规 dash.audio、杜比 dash.dolby.audio、Hi-Res dash.flac.audio
  const pools: any[] = [
    ...(Array.isArray(data?.dash?.audio) ? data.dash.audio : []),
    ...(Array.isArray(data?.dash?.dolby?.audio) ? data.dash.dolby.audio : []),
    ...(Array.isArray(data?.dash?.flac?.audio) ? data.dash.flac.audio : []),
  ];
  // 码率升序的条目 × 各条目的镜像列表 → 有序候选 URL 全集
  const audioUrls = pools
    .map(a => ({ a, bw: Number(a?.bandwidth) || Infinity }))
    .sort((x, y) => x.bw - y.bw)
    .flatMap(({ a }) => audioUrlsOf(a));
  return {
    audioUrls,
    durationSec,
    cid: Number(data?.cid) || undefined,
    // 诊断键：顶层键 + dash 内部键 + audio 数量——报错时一图知结构
    keys: `${Object.keys(data ?? {}).join(',')}`
      + `[dash:${data?.dash ? Object.keys(data.dash).join('|') : '无'}`
      + `|aud:${Array.isArray(data?.dash?.audio) ? data.dash.audio.length : '-'}]`,
  };
}

// playurl 取 DASH 音频流地址并下载；返回音频与视频时长（切片 offset 估算用）。
// pageFetch：页面上下文（content script）下载——Referer 与播放器一致，SW 直连被
// bilivideo 防盗链 403 时走此路；每个镜像先 pageFetch 再 SW 直连双试
export async function fetchBilibiliAudio(
  bvid: string, cid: number, fetcher: typeof fetch = fetch,
  pageFetch?: (url: string) => Promise<Blob>,
): Promise<{ blob: Blob; durationSec: number }> {
  let last: PlayurlData = { audioUrls: [], durationSec: 0, keys: '' };
  for (const q of PLAYURL_VARIANTS) {
    const res = await fetcher(
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&${q}`,
      { credentials: 'include' },
    );
    if (!res.ok) throw new VideoSummaryError('FETCH_FAILED', `playurl ${res.status}`);
    let j: any;
    try {
      j = await res.json();
    } catch {
      throw new VideoSummaryError('FETCH_FAILED', 'playurl 响应解析失败');
    }
    if (j?.code !== 0) throw new VideoSummaryError('FETCH_FAILED', `playurl code=${j?.code}`);
    last = pickAudio(j?.data);
    // playurl 按 cid 取流——响应 cid 与请求不符说明数据归属错，换下个变体
    if (last.audioUrls.length && (!last.cid || last.cid === cid)) break;
    last.audioUrls = [];
  }
  // 常规变体全败：WBI 签名 playurl 兜底（个别视频只在此接口给 DASH）
  if (!last.audioUrls.length) {
    const wbiData = await fetchWbiPlayurlData(bvid, cid, fetcher);
    if (wbiData) {
      last = pickAudio(wbiData);
      if (!(last.audioUrls.length && (!last.cid || last.cid === cid))) last.audioUrls = [];
    }
  }
  if (!last.audioUrls.length) {
    // 错误信息携带 data 键形——下次错配可直接从消息诊断（dash/durl/空 data 一目了然）
    console.warn('[vs-asr] playurl 无可用音频:', last.keys);
    throw new VideoSummaryError('FETCH_FAILED', `视频无可用音频流(data:${last.keys || '空'})`);
  }
  // bilivideo CDN 校验 Referer（必须是 bilibili.com 域）；不同镜像防盗链宽严不一——
  // baseUrl/backupUrl 逐个试，每个镜像先页面上下文（与播放器同 Referer）再 SW 直连
  let lastErr = '无响应';
  for (const u of last.audioUrls) {
    if (pageFetch) {
      try {
        const blob = await pageFetch(u);
        if (blob.size) return { blob, durationSec: last.durationSec };
        lastErr = '页面下载为空';
      } catch (e) {
        lastErr = `页面:${e instanceof Error ? e.message.slice(0, 60) : e}`;
      }
    }
    try {
      const audioRes = await fetcher(u, {
        credentials: 'include',
        referrer: 'https://www.bilibili.com/',
      });
      if (audioRes.ok) {
        const blob = await audioRes.blob();
        if (blob.size) return { blob, durationSec: last.durationSec };
        lastErr = '下载为空';
      } else {
        lastErr = `HTTP ${audioRes.status}`;
      }
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }
  throw new VideoSummaryError('FETCH_FAILED', `音频下载失败 ${lastErr}`);
}

// DASH 音频是 fragmented MP4：[ftyp][moov]=init 段，此后每个 moof 起一片媒体段。
// 长视频音频超 Whisper 25MB 时按 moof 边界切片：init + 连续媒体段 = 合法 m4a；
// 各片时间偏移 = 已消耗媒体字节比例 × 总时长（音频近似恒定码率，足够准确）
export function splitFmp4(
  buf: ArrayBuffer, maxBytes: number, durationSec: number,
): { blob: Blob; offsetSec: number }[] {
  if (buf.byteLength <= maxBytes) return [{ blob: new Blob([buf]), offsetSec: 0 }];
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  const bounds: number[] = []; // 每个 moof 的起始位置
  let pos = 0, initEnd = 0;
  while (pos + 8 <= u8.byteLength) {
    let size = dv.getUint32(pos);
    const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
    if (size === 1) size = Number(dv.getBigUint64(pos + 8)); // largesize
    else if (size === 0) size = u8.byteLength - pos; // 延伸到文件尾
    if (size < 8 || pos + size > u8.byteLength) break;
    if (type === 'moof') bounds.push(pos);
    if (initEnd === 0 && type !== 'ftyp' && type !== 'styp' && type !== 'moov') initEnd = pos;
    pos += size;
  }
  // 非 fMP4（普通 m4a）或无法解析：整段超上限——交给上层报错而非乱切
  if (!bounds.length || !initEnd) {
    throw new VideoSummaryError('FETCH_FAILED', '音频格式不支持分片且超过大小限制');
  }
  const init = u8.slice(0, initEnd);
  const mediaTotal = u8.byteLength - initEnd;
  const chunks: { blob: Blob; offsetSec: number }[] = [];
  let i = 0, consumed = 0;
  while (i < bounds.length) {
    let j = i;
    // 逐片段尝试纳入本 chunk：纳入片段 j 后的字节 = init + bounds[i]..segEnd
    while (j < bounds.length) {
      const segEnd = j + 1 < bounds.length ? bounds[j + 1] : u8.byteLength;
      const chunkEnd = init.length + segEnd - bounds[i];
      if (j > i && chunkEnd > maxBytes) break; // 再加片段就超限，收尾
      j++;
      if (chunkEnd > maxBytes) break; // 首段就超限也至少带一片（防死循环）
    }
    const end = j < bounds.length ? bounds[j] : u8.byteLength;
    const media = u8.slice(bounds[i], end);
    const offsetSec = durationSec > 0 ? (consumed / mediaTotal) * durationSec : 0;
    chunks.push({ blob: new Blob([init, media]), offsetSec });
    consumed += media.byteLength;
    i = j;
  }
  return chunks;
}

// OpenAI 兼容 /audio/transcriptions（Groq Whisper、OpenAI Whisper 等）
export async function transcribeWhisper(
  audio: Blob, settings: Pick<Settings, 'asrEndpoint' | 'asrApiKey' | 'asrModel'>,
  fetcher: typeof fetch = fetch,
): Promise<{ segments: TranscriptSegment[]; language?: string }> {
  const fd = new FormData();
  fd.append('file', audio, 'audio.m4a');
  fd.append('model', settings.asrModel || 'whisper-large-v3-turbo');
  fd.append('response_format', 'verbose_json');
  const url = `${String(settings.asrEndpoint ?? '').replace(/\/+$/, '')}/audio/transcriptions`;
  const host = (() => { try { return new URL(url).host; } catch { return url.slice(0, 60) || '(空端点)'; } })();
  // 网络层失败（Failed to fetch：端点不可达/代理断流）重试一次——上传 8MB 分片
  // 走代理时偶发 socket 级中断，重试成本远低于整段重来。
  // 429 限流另行退避：尊重 Retry-After（缺失回退指数档）至多两轮——ASR 多分片
  // 场景 RPM 是常态限制，直接把 429 抛给用户意味着整段转写前功尽弃
  let res: Response | null = null;
  let netErr = '';
  let netRetried = false, rlRetries = 0;
  for (;;) {
    try {
      res = await fetcher(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${settings.asrApiKey}` },
        body: fd,
        signal: AbortSignal.timeout(300_000), // 长音频转写可能要几分钟
      });
    } catch (e) {
      netErr = String((e as Error)?.message ?? e).slice(0, 200);
      res = null;
      if (!netRetried) { netRetried = true; await sleep(1500); continue; }
      break;
    }
    if (res.status === 429 && rlRetries < 2) {
      rlRetries++;
      await sleep(retryAfterMs(res, rlRetries - 1));
      res = null;
      continue;
    }
    break;
  }
  if (!res) {
    throw new VideoSummaryError('FETCH_FAILED', `语音识别请求失败(${host}): ${netErr}——检查 ASR 端点地址与代理连通性`);
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch { /* 忽略 */ }
    // 402/欠费类响应 → 直达行动的提示（SiliconFlow code 30001、OpenAI 额度耗尽等）
    const billing = res.status === 402 || /balance|insufficient_quota|余额|欠费/i.test(detail);
    throw new VideoSummaryError('FETCH_FAILED',
      `语音识别失败 ${res.status}${detail ? `: ${detail}` : ''}`
      + (billing ? '——账户余额不足：请充值或换免费额度模型' : ''));
  }
  let j: any;
  try {
    j = await res.json();
  } catch {
    throw new VideoSummaryError('FETCH_FAILED', '语音识别响应解析失败');
  }
  const segments: TranscriptSegment[] = (Array.isArray(j?.segments) ? j.segments : [])
    .map((s: any) => ({
      start: Number(s?.start) || 0,
      duration: Math.max(0, (Number(s?.end) || 0) - (Number(s?.start) || 0)),
      text: String(s?.text ?? '').trim(),
    }))
    .filter((s: TranscriptSegment) => s.text);
  // 端点不返回 segments 时（如只给整段 text）退化为单段——时间戳丢失但不空转
  if (!segments.length) {
    const text = String(j?.text ?? '').trim();
    if (!text) throw new VideoSummaryError('NO_CAPTIONS', '语音识别结果为空');
    segments.push({ start: 0, duration: 0, text });
  }
  return { segments, language: typeof j?.language === 'string' ? j.language : undefined };
}

// 0.5s 16kHz 单声道正弦音 WAV——端点连通性测试用。
// 不送纯静音：个别端点把全零音频当空请求拒，给个 440Hz 音更稳
export function makeTestWav(seconds = 0.5, freq = 440): Blob {
  const rate = 16000;
  const n = Math.floor(rate * seconds);
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  const ws = (o: number, s: string) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); ws(8, 'WAVE');
  ws(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); dv.setUint32(24, rate, true); // 单声道 16kHz
  dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  ws(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    dv.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 0.3 * 32767), true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// 设置页「测试连接」：往端点发一个 0.5s 测试音频。200 = 端点/密钥/模型链路
// 全通（识别内容无关紧要）；状态码分类成可行动结论，比笼统报错有用
export async function testAsrEndpoint(
  settings: Pick<Settings, 'asrEndpoint' | 'asrApiKey' | 'asrModel'>,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const url = `${String(settings.asrEndpoint ?? '').replace(/\/+$/, '')}/audio/transcriptions`;
  const host = (() => { try { return new URL(url).host; } catch { return ''; } })();
  if (!host) throw new Error('端点地址无效');
  const fd = new FormData();
  fd.append('file', makeTestWav(), 'test.wav');
  fd.append('model', settings.asrModel || 'whisper-1');
  let res: Response;
  try {
    res = await fetcher(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.asrApiKey}` },
      body: fd,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new Error(`无法连接 ${host}（${String((e as Error)?.message ?? e).slice(0, 80)}）——检查端点地址/代理/权限`);
  }
  if (res.ok) return `连接成功——${host} 端点/密钥/模型可用`;
  const body = (await res.text().catch(() => '')).slice(0, 160);
  if (res.status === 401 || res.status === 403) {
    throw new Error(`密钥无效或无权限（HTTP ${res.status}）${body ? `：${body}` : ''}`);
  }
  if (res.status === 404) throw new Error('端点路径不存在（404）——检查地址是否以 /v1 结尾');
  if (res.status === 402 || /balance|insufficient_quota|余额|欠费/i.test(body)) {
    throw new Error(`账户余额不足（HTTP ${res.status}）——请充值或换免费额度模型${body ? `：${body}` : ''}`);
  }
  throw new Error(`HTTP ${res.status}${body ? `：${body}` : ''}`);
}

// 单片转写器签名：默认走 Whisper 兼容端点；注入点留给测试替换实现
export type ChunkTranscriber = (audio: Blob) => Promise<{ segments: TranscriptSegment[]; language?: string }>;

// 顶层入口：view API 权威解析 cid（不信任入参——字幕路径的 cid 可能属于别的视频）→
// 多 P 时按页面标题校验分 P 归属 → B站音频 →（超限按 fMP4 边界分片）→ Whisper 逐片转写合并
export async function transcribeBilibiliAudio(
  bvid: string, p: number,
  settings: Pick<Settings, 'asrEndpoint' | 'asrApiKey' | 'asrModel'>,
  fetcher: typeof fetch = fetch, progress?: ProgressReporter,
  expectedTitle?: string, pageFetch?: (url: string) => Promise<Blob>,
  transcribe: ChunkTranscriber = a => transcribeWhisper(a, settings, fetcher),
): Promise<TranscriptResult> {
  // 必须自己解析：调用方手里的 cid 可能已在 subtitles 归属校验中被判为脏值；
  // 标题校验分P——p 取错时 pages[p-1] 是别的分P，会拉到错视频的音频
  const page = await resolveBilibiliPage(bvid, p, fetcher, expectedTitle);
  const cid = page.cid;
  progress?.({ stage: 'asr', i: 1, n: 2 });
  const { blob, durationSec } = await fetchBilibiliAudio(bvid, cid, fetcher, pageFetch);
  // 下载截断防线：B站音轨最低约 64kbps(≈8KB/s)，字节/秒不足一半几乎必为中途截断——
  // 截断音频能正常解码出开头片段（如 40 秒片头音乐），放行会让 LLM 把残片当全片写"纯音乐"式总结
  if (durationSec >= 60 && blob.size / durationSec < 4000) {
    throw new VideoSummaryError('FETCH_FAILED',
      `音频疑似下载截断：仅 ${(blob.size / 1048576).toFixed(1)}MB / 视频约 ${Math.round(durationSec / 60)} 分钟，请重试`);
  }
  const buf = await blob.arrayBuffer();
  let chunks = splitFmp4(buf, ASR_MAX_BYTES, durationSec);
  const segments: TranscriptSegment[] = [];
  let language: string | undefined;
  let partial: boolean | undefined, coverageSec: number | undefined;
  const reportChunk = (done: number) =>
    progress?.(chunks.length > 1 ? { stage: 'asr_chunk', i: done, n: chunks.length } : { stage: 'asr', i: 2, n: 2 });
  const merge = (r: { segments: TranscriptSegment[]; language?: string }, offsetSec: number) => {
    language ||= r.language;
    for (const s of r.segments) segments.push({ ...s, start: s.start + offsetSec });
  };
  // Groq 免费档限 RPM——其端点保串行 + 800ms 间隔防限流；其他端点（SiliconFlow 等）
  // 3 片并发，长视频转写耗时约缩短到原来的 1/3
  const groq = /(^|\.)groq\.com/i.test(String(settings.asrEndpoint ?? ''));
  const CONCURRENCY = groq ? 1 : 3;
  // 首片单独先跑：text-only 端点（SiliconFlow 只回 {text}，无时间戳）拿到真实响应
  // 才识别得出——等并发批发出后再发现就来不及改细切了。首片失败沿用"不降级"语义直接抛
  reportChunk(1);
  const first = await transcribe(chunks[0].blob);
  let startAt = 1;
  // 无时间戳端点（整片收成一条 0 时长段）→ 45 分钟只有一个 0:00 锚点，章节吸附/
  // 字幕跳转全废。长视频检测到后改细粒度重切——每片起始边界本来就是真实时间
  if (durationSec >= 300 && !first.segments.some(s => s.duration > 0)) {
    try {
      const finer = splitFmp4(buf, ASR_FINE_BYTES, durationSec);
      if (finer.length > chunks.length) { chunks = finer; startAt = 0; }
    } catch { /* 细切失败（非 fMP4 等）→ 保留单段结果，文本仍可用 */ }
  }
  if (startAt === 1) merge(first, chunks[0].offsetSec); // 重切后旧首片结果作废
  // 余片按并发批跑；首个失败片即停——只纳入其前缀保证覆盖连续（同批后续成功的丢弃，
  // 否则转写文本出现空洞、时间轴跳段）
  let failedAt = -1; let failErr: unknown;
  for (let i = startAt; i < chunks.length; i += CONCURRENCY) {
    const batch = chunks.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(batch.map(c => transcribe(c.blob)));
    for (let j = 0; j < settled.length; j++) {
      const r = settled[j];
      if (r.status === 'fulfilled') merge(r.value, batch[j].offsetSec);
      else { failedAt = i + j; failErr = r.reason; break; }
    }
    if (failedAt >= 0) break;
    reportChunk(i + batch.length);
    if (groq && i + batch.length < chunks.length) await new Promise(r2 => setTimeout(r2, 800));
  }
  if (failedAt >= 0) {
    // 中途分片失败（配额耗尽/网络中断）：已识别部分照常返回降级结果，
    // 远好于全灭；partial 标记让上层不缓存残缺总结
    if (segments.length) {
      partial = true;
      coverageSec = chunks[failedAt].offsetSec;
      console.warn(`[vs-asr] 第${failedAt + 1}片转写失败，返回前${Math.round(coverageSec / 60)}分钟部分结果:`, failErr);
    } else {
      throw failErr;
    }
  }
  // 覆盖校验（长视频）：末段字幕终点远低于时长 = 解码静默截断（下全了但只解出开头片段）。
  // 宁可明确报错，不让 LLM 把 30 秒残片当全片写出"纯音乐"式误导总结
  const lastEnd = segments.reduce((m, s) => Math.max(m, s.start + s.duration), 0);
  if (!partial && durationSec >= 300 && lastEnd > 0 && lastEnd < Math.min(90, durationSec * 0.2)) {
    throw new VideoSummaryError('FETCH_FAILED',
      `仅转写出前 ${Math.round(lastEnd)} 秒（视频约 ${Math.round(durationSec / 60)} 分钟）——音频解码疑似不完整，请重试或更换 ASR 端点/模型`);
  }
  // 中度缺失：按真实覆盖标 partial（不缓存残缺、调试行可见）；
  // 抛异常路径的 coverageSec 也校正为末段终点——比失败片偏移更准确
  if (!partial && durationSec >= 300 && lastEnd > 0 && lastEnd < durationSec * 0.6) {
    partial = true;
    coverageSec = lastEnd;
  }
  if (partial && lastEnd) coverageSec = lastEnd;
  return { videoId: bvid, title: '', trackKind: 'auto', language, segments, resolvedCid: cid, via: 'asr', partial, coverageSec };
}
