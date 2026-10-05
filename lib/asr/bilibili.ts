import type { ProgressReporter, Settings, TranscriptResult, TranscriptSegment } from '../types';
import { VideoSummaryError } from '../types';

// Groq Whisper 单请求上限 25MB；低码率音频 ~0.5-1MB/分钟，留 1MB 余量
export const ASR_MAX_BYTES = 24 * 1024 * 1024;

// playurl 取 DASH 音频流地址：fnval=4048 请求全部 DASH 格式；
// 选最低码率音频（ASR 不需要音质，体积最小=可覆盖更长视频）
export async function fetchBilibiliAudio(
  bvid: string, cid: number, fetcher: typeof fetch = fetch,
): Promise<Blob> {
  const res = await fetcher(
    `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=4048&platform=html5`,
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
  const audios: any[] = Array.isArray(j?.data?.dash?.audio) ? j.data.dash.audio : [];
  const best = audios
    .filter(a => typeof a?.baseUrl === 'string' && a.baseUrl)
    .sort((a, b) => (Number(a?.bandwidth) || Infinity) - (Number(b?.bandwidth) || Infinity))[0];
  if (!best) throw new VideoSummaryError('FETCH_FAILED', '视频无可用音频流');
  // bilivideo CDN 校验 Referer，必须是 bilibili.com 域
  const audioRes = await fetcher(String(best.baseUrl), {
    credentials: 'include',
    referrer: 'https://www.bilibili.com/',
  });
  if (!audioRes.ok) throw new VideoSummaryError('FETCH_FAILED', `音频下载失败 ${audioRes.status}`);
  const blob = await audioRes.blob();
  if (!blob.size) throw new VideoSummaryError('FETCH_FAILED', '音频下载为空');
  if (blob.size > ASR_MAX_BYTES) {
    throw new VideoSummaryError('FETCH_FAILED', '视频音频过大，语音识别暂不支持超长视频');
  }
  return blob;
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
  let res: Response;
  try {
    const fetcher_ = fetcher;
    res = await fetcher_(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.asrApiKey}` },
      body: fd,
      signal: AbortSignal.timeout(300_000), // 长音频转写可能要几分钟
    });
  } catch (e) {
    throw new VideoSummaryError('FETCH_FAILED', `语音识别请求失败: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch { /* 忽略 */ }
    throw new VideoSummaryError('FETCH_FAILED', `语音识别失败 ${res.status}${detail ? `: ${detail}` : ''}`);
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

// 顶层入口：B站音频 → Whisper 转写 → TranscriptResult（与字幕路径产物同构，下游无感）
export async function transcribeBilibiliAudio(
  bvid: string, cid: number,
  settings: Pick<Settings, 'asrEndpoint' | 'asrApiKey' | 'asrModel'>,
  fetcher: typeof fetch = fetch, progress?: ProgressReporter,
): Promise<TranscriptResult> {
  progress?.({ stage: 'asr', i: 1, n: 2 });
  const audio = await fetchBilibiliAudio(bvid, cid, fetcher);
  progress?.({ stage: 'asr', i: 2, n: 2 });
  const { segments, language } = await transcribeWhisper(audio, settings, fetcher);
  return { videoId: bvid, title: '', trackKind: 'auto', language, segments };
}
