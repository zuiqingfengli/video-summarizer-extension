import { browser } from 'wxt/browser';
import { env, pipeline } from '@huggingface/transformers';
import { fmp4ToAdts, isMp4Family } from '../../lib/asr/fmp4';

// —— 本地 ASR：transformers.js 在 offscreen 文档里跑 Whisper ——
// 设备：优先 WebGPU（走显卡），无 WebGPU 回退 WASM CPU。
// MV3 页面约束：非跨域隔离 → SharedArrayBuffer 不可用 → 单线程；
// blob: worker 违反 CSP → 关 proxy；wasm/mjs 运行文件由 public/ort 提供。
const wasm = (env.backends as any)?.onnx?.wasm;
if (wasm) {
  wasm.numThreads = 1;
  wasm.proxy = false;
  wasm.wasmPaths = (globalThis as any).chrome?.runtime?.getURL?.('ort/') ?? 'ort/';
}
env.allowLocalModels = false;

// 档位 → HuggingFace 模型。tiny 最快最省内存，base 是中文效果/体积的平衡点，
// small 更准但下载 ~480MB。q8 量化给 CPU 档省一半体积；WebGPU 用 fp32 稳跑。
const MODEL_IDS: Record<string, string> = {
  'whisper-tiny': 'onnx-community/whisper-tiny',
  'whisper-base': 'onnx-community/whisper-base',
  'whisper-small': 'onnx-community/whisper-small',
};
const HF_MIRROR = 'https://hf-mirror.com'; // huggingface.co 大陆不可达时的镜像

async function hasGpuAdapter(): Promise<boolean> {
  try {
    const gpu = (navigator as any).gpu;
    return !!(gpu?.requestAdapter && await gpu.requestAdapter());
  } catch {
    return false;
  }
}

// 用户可选 auto/webgpu/wasm：auto=有显卡走 WebGPU；显式 webgpu 但无适配器 → 明确报错
// （WebGPU EP 初始化失败时在 getPipeline 里再兜底回退 wasm，不让任务全灭）
async function resolveDevice(pref?: string): Promise<'webgpu' | 'wasm'> {
  if (pref === 'wasm') return 'wasm';
  if (await hasGpuAdapter()) return 'webgpu';
  if (pref === 'webgpu') throw new Error('WebGPU 不可用：未检测到 GPU——请在设置里改回「自动」或「CPU」');
  return 'wasm';
}

let cur: { key: string; pipe: Promise<any> } | null = null;
// 最近一次成功加载用的设备——preload 响应回显给设置页（GPU/CPU）
let lastDevice: 'webgpu' | 'wasm' | null = null;

// 模型懒加载：首个分片触发下载（进度经 ASR_PROGRESS 转发给面板），之后复用；
// 失败清缓存下次重试——不把坏 promise 留活口
function getPipeline(model: string, tabId?: number, devicePref?: string): Promise<any> {
  const modelId = MODEL_IDS[model] ?? MODEL_IDS['whisper-base'];
  const pref = devicePref === 'webgpu' || devicePref === 'wasm' ? devicePref : 'auto';
  const cacheKey = `${modelId}|${pref}`; // 切设备要重建 pipeline——缓存键带上偏好
  if (cur?.key === cacheKey) return cur.pipe;
  const report = (i: number, n: number, delta: string) => {
    // 广播：SW 按 tabId 转发面板；选项页直接收听（preload 进度）
    browser.runtime.sendMessage({
      type: 'ASR_PROGRESS', tabId, model: modelId,
      info: { stage: 'asr_model', i, n, delta },
    }).catch(() => {});
  };
  const p = (async () => {
    let device = await resolveDevice(pref);
    const done = new Set<string>();
    const total = new Set<string>();
    const make = (dev: 'webgpu' | 'wasm') => pipeline('automatic-speech-recognition', modelId, {
      device: dev, dtype: dev === 'webgpu' ? 'fp32' : 'q8',
      progress_callback: (pg: any) => {
        if (pg?.file) total.add(pg.file);
        if (pg?.status === 'progress' && typeof pg.progress === 'number') {
          const name = String(pg.file).split('/').pop() ?? '';
          report(done.size, Math.max(total.size, 1), `${name} ${Math.floor(pg.progress)}%`);
        } else if (pg?.status === 'done' && pg?.file) {
          done.add(pg.file);
          report(done.size, Math.max(total.size, 1), '');
        }
      },
    });
    const runWithMirror = async (dev: 'webgpu' | 'wasm') => {
      try {
        return await make(dev);
      } catch (e) {
        // 大概率是 huggingface.co 不可达（大陆）——切镜像重试一次
        (env as any).remoteHost = HF_MIRROR;
        try {
          return await make(dev);
        } catch {
          throw e; // 镜像也失败时抛原始错误（信息更有诊断价值）
        }
      }
    };
    let obj: any;
    try {
      obj = await runWithMirror(device);
    } catch (e) {
      // WebGPU EP 初始化失败（驱动/着色器编译等）——回退 CPU 保证任务能跑完
      if (device !== 'webgpu') throw e;
      device = 'wasm';
      obj = await runWithMirror('wasm');
    }
    lastDevice = device;
    return obj;
  })();
  cur = { key: cacheKey, pipe: p };
  p.catch(() => { if (cur?.pipe === p) cur = null; });
  return p;
}

// m4a → 16kHz 单声道 Float32Array：AudioContext({sampleRate}) 的 decodeAudioData
// 会顺带重采样。fMP4 在部分 Chromium 内核（Chrome/Edge）直解不稳——moov 空采样表
// 常被拒；失败时拆 AAC 帧包 ADTS 头再解（fmp4ToAdts 对不支持编码报诊断性错误）
// CDN 偶尔对存储的压缩文件不再标 Content-Encoding——原始 gzip 直发。
// 1f 8b 魔数识别后解压重试（DecompressionStream 内置，零成本）
async function maybeGunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  try {
    const stream = new Blob([bytes as unknown as BlobPart]).stream()
      .pipeThrough(new (globalThis as any).DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return bytes; // 解压失败按原始内容继续——诊断留给下游
  }
}

async function decodeToPcm(bytes: Uint8Array): Promise<Float32Array> {
  const AC = (globalThis as any).AudioContext;
  if (!AC) throw new Error('AudioContext 不可用');
  const ctx = new AC({ sampleRate: 16000 });
  const slice = (u8: Uint8Array) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
  const rms = (d: Float32Array) => {
    let s = 0;
    for (let i = 0; i < d.length; i++) s += d[i] * d[i];
    return Math.sqrt(s / Math.max(d.length, 1));
  };
  try {
    const raw = await maybeGunzip(bytes);
    let buf: any;
    // MP4 族优先走拆帧重封装：decodeAudioData 对 fMP4 会「假成功」——空采样表
    // 被解析后返回静音/噪声 PCM 而不抛错，Whisper 听噪声只剩幻觉（单词循环）。
    // 重封装失败才回退直解（非 MP4 容器如 WAV/MP3 由此进入）；直解也失败时报
    // 重封装的诊断错误（含编码/盒结构信息），比解码器的笼统报错有用。
    let repackErr: unknown = null;
    if (isMp4Family(raw)) {
      try {
        buf = await ctx.decodeAudioData(slice(fmp4ToAdts(raw)));
      } catch (e) {
        repackErr = e;
      }
    }
    if (!buf) {
      try {
        buf = await ctx.decodeAudioData(slice(raw));
      } catch (e) {
        throw repackErr ?? e;
      }
    }
    let data = buf.getChannelData(0);
    if (buf.numberOfChannels > 1) {
      const d2 = buf.getChannelData(1);
      const mono = Float32Array.from(data);
      for (let i = 0; i < mono.length; i++) mono[i] = (mono[i] + d2[i]) / 2;
      // 反相双声道混合会抵消成近静音——检出后退回单声道，别让幻觉吃掉
      data = rms(mono) < 0.001 && rms(data) > 0.01 ? data : mono;
    }
    // PCM 健全性：太短或近静音说明解码出来的是垃圾——直接报错比让 Whisper
    // 对噪声幻觉出「million million…」再污染总结强
    const r = rms(data);
    if (data.length < 16000 || r < 0.0005) {
      throw new Error(
        `解码结果异常：时长 ${(data.length / 16000).toFixed(1)}s，RMS=${r.toFixed(4)}`
        + '——音频疑似静音/噪声，请改用云端 ASR 或反馈该视频');
    }
    return data;
  } finally {
    ctx.close?.().catch?.(() => {});
  }
}

// Whisper 对噪声/静音的经典幻觉：同一单词整段循环（"million million…"）。
// ≥4 个词且单一词占比 ≥70% 的段判为幻觉丢弃——真字幕不会长这样
const isHallucinationLoop = (text: string) => {
  const w = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (w.length < 4) return false;
  const freq = new Map<string, number>();
  for (const x of w) freq.set(x, (freq.get(x) ?? 0) + 1);
  return Math.max(...freq.values()) / w.length >= 0.7;
};

// whisper zh 输出老爱出繁体——用简体提示词把解码器往简体偏（HF prompt_ids 等价物）：
// 前缀 = [sot, <|zh|>, <|transcribe|>] + 提示词 ids，经 decoder_input_ids 直通 generate
let zhInitIds: number[] | null | undefined; // undefined=未尝试 null=拿不到
async function getZhInitIds(asr: any): Promise<number[] | undefined> {
  if (zhInitIds !== undefined) return zhInitIds ?? undefined;
  zhInitIds = null;
  try {
    const gc = asr.model?.generation_config;
    const enc = await asr.tokenizer?.('以下是简体中文的普通话转写：', { add_special_tokens: false });
    const raw = enc?.input_ids;
    const ids = (Array.isArray(raw) ? raw : raw?.tolist?.() ?? [[]])[0] ?? [];
    const sot = Number(gc?.decoder_start_token_id);
    const lang = Number(gc?.lang_to_id?.['<|zh|>']);
    const task = Number(gc?.task_to_id?.transcribe);
    if (Number.isFinite(sot) && Number.isFinite(lang) && Number.isFinite(task) && ids.length) {
      zhInitIds = [sot, lang, task, ...ids.map(Number)];
    }
  } catch { /* 拿不到 tokenizer/config 就无提示词，照常转写 */ }
  return zhInitIds ?? undefined;
}

// getPipeline 初始化 + Whisper 推理全程，transformers.js 只在下载时发进度——
// 缓存命中后的编译/推理全静默，45min 音频 CPU 档要跑半小时+，面板会一直停在
// 最后一条事件像是卡死。全程每 30s 报一次已用分钟数（模型期/推理期分阶段），
// 顺带充当活性探针——计时器还在跳 = offscreen 没死
async function transcribe(b64: string, model: string, tabId?: number, device?: string, lang?: string) {
  const modelId = MODEL_IDS[model] ?? MODEL_IDS['whisper-base'];
  const t0 = Date.now();
  let phase: 'asr_model' | 'asr_infer' = 'asr_model';
  const beat = setInterval(() => {
    browser.runtime.sendMessage({
      type: 'ASR_PROGRESS', tabId, model: modelId,
      info: { stage: phase, i: Math.floor((Date.now() - t0) / 60000) },
    }).catch(() => {});
  }, 30_000);
  let out: any;
  try {
    const asr = await getPipeline(model, tabId, device);
    phase = 'asr_infer'; // 模型就绪→进入识别，面板文案随之切换
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const pcm = await decodeToPcm(bytes);
    out = await asr(pcm, {
      sampling_rate: 16000,
      return_timestamps: true,
      chunk_length_s: 30,
      stride_length_s: 5,
      task: 'transcribe',
      // 语种提示（B站传 zh）：噪声输入下约束解码器语种，抑制英文单词幻觉
      ...(lang ? { language: lang } : {}),
      // zh 时注入简体偏置提示词（失败则 undefined，不影响正常转写）
      ...(lang === 'zh' ? { decoder_input_ids: await getZhInitIds(asr) } : {}),
    });
  } finally {
    clearInterval(beat);
  }
  const chunks: any[] = Array.isArray(out?.chunks) ? out.chunks : [];
  let raw = 0;
  const segments = chunks
    .map(c => {
      const s = Number(c?.timestamp?.[0]) || 0;
      const e = Number(c?.timestamp?.[1]) || s;
      return { start: s, duration: Math.max(0, e - s), text: String(c?.text ?? '').trim() };
    })
    .filter(s => {
      if (!s.text) return false;
      raw++;
      return !isHallucinationLoop(s.text);
    });
  if (!segments.length && typeof out?.text === 'string' && out.text.trim()
    && !isHallucinationLoop(out.text.trim())) {
    segments.push({ start: 0, duration: 0, text: out.text.trim() });
  }
  if (!segments.length) {
    throw new Error(raw
      ? '识别结果疑似噪声幻觉（音频可能为静音或解码异常），请改用云端 ASR'
      : '本地语音识别结果为空');
  }
  return { ok: true as const, segments, device: lastDevice };
}

const errPayload = (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) });

// 长任务保活：转写/预载动辄几十分钟且静默无消息——Chrome 会当空闲文档回收
// offscreen，SW 等待期间也可能被终止（通道暴毙 → "channel closed" 裸错）。
// 有活干时每 20s 戳一次 runtime：消息事件同时给文档和 SW 续命；空闲不心跳，
// 让 Chrome 照常用完即收（模型占内存不小，别长期挂住）
let heartbeat: ReturnType<typeof setInterval> | null = null;
const startHeartbeat = () => {
  heartbeat ??= setInterval(() => {
    browser.runtime.sendMessage({ type: 'ASR_PING' }).catch(() => {});
  }, 20_000);
};
const stopHeartbeat = () => {
  if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
};

browser.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
  // 非本组件消息不同步返回 true、也不响应——避免抢占发给其它上下文的响应。
  if (msg?.target !== 'asr-offscreen') return undefined as never;
  (async () => {
    try {
      // sender 协议：载荷在 prompt 字段里（{target, kind, prompt}）
      const p = msg.prompt ?? {};
      startHeartbeat();
      if (msg.kind === 'transcribe') {
        if (!p.b64) return sendResponse({ ok: false, error: '音频数据为空（消息载荷缺失）' });
        const r = await transcribe(String(p.b64), String(p.model ?? ''), p.tabId, p.device, p.lang);
        return sendResponse(r);
      }
      if (msg.kind === 'preload') {
        // 设置页预下载：加载即全量下载+编译；device 回显 GPU/CPU
        await getPipeline(String(p.model ?? ''), undefined, p.device);
        return sendResponse({ ok: true, device: lastDevice });
      }
      return sendResponse({ ok: false, error: 'unknown kind' });
    } catch (e) {
      sendResponse(errPayload(e));
    } finally {
      stopHeartbeat();
    }
  })();
  return true; // 异步响应
});
