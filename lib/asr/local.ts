import { createOffscreenSender } from '../llm/gemini-nano';
import { TranscriptSegment, VideoSummaryError } from '../types';

// —— 本地 ASR 的 SW 侧客户端 ——
// 音频分片（fMP4 m4a）b64 编码后经 runtime.sendMessage 进 offscreen 文档，
// 那里跑 transformers.js Whisper（WebGPU 优先，无卡回退 WASM CPU）。
// 单分片 ≤24MB → b64 ~33MB，低于消息体积上限。

// sender 复用 nano 的 createOffscreenSender：同一 offscreen.html 文档（多监听器按 target 分流）、
// 同一套 ensure/重连/超时机制。单分片 CPU 转写可能数分钟——超时可到 15 分钟。
let sender: ReturnType<typeof createOffscreenSender> | null = null;
const getSender = () => sender ??= createOffscreenSender({
  target: 'asr-offscreen',
  timeoutMs: 900_000,
  timeoutError: () => new VideoSummaryError('FETCH_FAILED', '本地语音识别超时'),
  // offscreen 被杀（OOM/空闲回收）算连接错误自动重发——重试要重新解码+推理，
  // 代价不小，故只留 2 次而非默认 3 次
  retryDelays: [100, 500],
});

function blobToB64(buf: ArrayBuffer): string {
  const u8 = new Uint8Array(buf);
  let bin = '';
  const CH = 0x8000; // fromCharCode 变参上限——32k 一段
  for (let i = 0; i < u8.length; i += CH) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + CH) as unknown as number[]);
  }
  return btoa(bin);
}

/**
 * 转写单个音频分片。tabId 仅用于模型下载进度经 SW 转发到发起面板；
 * 未提供时静默不报错（测试/其他调用方无面板上下文）。
 * send 注入以便测试——生产路径用懒加载的 offscreen sender。
 */
export async function transcribeLocalChunk(
  audio: Blob, model: string, tabId?: number, device?: string, lang?: string,
  send: (kind: string, payload: unknown) => Promise<any> = (k, p) => getSender()(k, p),
): Promise<{ segments: TranscriptSegment[]; language?: string }> {
  let res: any;
  try {
    res = await send('transcribe', { b64: blobToB64(await audio.arrayBuffer()), model, tabId, device, lang });
  } catch (e) {
    // 通道级失败（offscreen 被杀/重建次数用尽）也统一包装——裸英文异常直接进面板不友好
    throw new VideoSummaryError('FETCH_FAILED',
      `本地语音识别失败: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
  }
  if (!res?.ok) {
    throw new VideoSummaryError('FETCH_FAILED', `本地语音识别失败: ${String(res?.error ?? '无响应').slice(0, 160)}`);
  }
  const segments: TranscriptSegment[] = (Array.isArray(res.segments) ? res.segments : [])
    .map((s: any) => ({
      start: Number(s?.start) || 0,
      duration: Math.max(0, Number(s?.duration) || 0),
      text: String(s?.text ?? '').trim(),
    }))
    .filter((s: TranscriptSegment) => s.text);
  if (!segments.length) throw new VideoSummaryError('NO_CAPTIONS', '本地语音识别结果为空');
  return { segments, language: typeof res.language === 'string' ? res.language : undefined };
}
