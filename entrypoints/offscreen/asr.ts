import { browser } from 'wxt/browser';
import { env, pipeline } from '@huggingface/transformers';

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

async function detectDevice(): Promise<'webgpu' | 'wasm'> {
  try {
    const gpu = (navigator as any).gpu;
    if (!gpu?.requestAdapter) return 'wasm';
    return (await gpu.requestAdapter()) ? 'webgpu' : 'wasm';
  } catch {
    return 'wasm';
  }
}

let cur: { key: string; pipe: Promise<any> } | null = null;
// 最近一次成功加载用的设备——preload 响应回显给设置页（GPU/CPU）
let lastDevice: 'webgpu' | 'wasm' | null = null;

// 模型懒加载：首个分片触发下载（进度经 ASR_PROGRESS 转发给面板），之后复用；
// 失败清缓存下次重试——不把坏 promise 留活口
function getPipeline(model: string, tabId?: number): Promise<any> {
  const modelId = MODEL_IDS[model] ?? MODEL_IDS['whisper-base'];
  if (cur?.key === modelId) return cur.pipe;
  const report = (i: number, n: number, delta: string) => {
    // 广播：SW 按 tabId 转发面板；选项页直接收听（preload 进度）
    browser.runtime.sendMessage({
      type: 'ASR_PROGRESS', tabId, model: modelId,
      info: { stage: 'asr_model', i, n, delta },
    }).catch(() => {});
  };
  const p = (async () => {
    const device = await detectDevice();
    const dtype = device === 'webgpu' ? 'fp32' : 'q8';
    const done = new Set<string>();
    const total = new Set<string>();
    const make = () => pipeline('automatic-speech-recognition', modelId, {
      device, dtype,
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
    const run = async () => {
      try {
        return await make();
      } catch (e) {
        // 大概率是 huggingface.co 不可达（大陆）——切镜像重试一次
        (env as any).remoteHost = HF_MIRROR;
        try {
          return await make();
        } catch {
          throw e; // 镜像也失败时抛原始错误（信息更有诊断价值）
        }
      }
    };
    const obj = await run();
    lastDevice = device;
    return obj;
  })();
  cur = { key: modelId, pipe: p };
  p.catch(() => { if (cur?.pipe === p) cur = null; });
  return p;
}

// m4a → 16kHz 单声道 Float32Array：AudioContext({sampleRate}) 的 decodeAudioData
// 会顺带重采样；fMP4/AAC 由 Chrome 内置 ffmpeg 解码
async function decodeToPcm(bytes: Uint8Array): Promise<Float32Array> {
  const AC = (globalThis as any).AudioContext;
  if (!AC) throw new Error('AudioContext 不可用');
  const ctx = new AC({ sampleRate: 16000 });
  try {
    const buf = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    const data = buf.getChannelData(0);
    if (buf.numberOfChannels > 1) {
      const d2 = buf.getChannelData(1);
      for (let i = 0; i < data.length; i++) data[i] = (data[i] + d2[i]) / 2;
    }
    return data;
  } finally {
    ctx.close?.().catch?.(() => {});
  }
}

async function transcribe(b64: string, model: string, tabId?: number) {
  const asr = await getPipeline(model, tabId);
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const pcm = await decodeToPcm(bytes);
  const out = await asr(pcm, {
    sampling_rate: 16000,
    return_timestamps: true,
    chunk_length_s: 30,
    stride_length_s: 5,
    task: 'transcribe',
  });
  const chunks: any[] = Array.isArray(out?.chunks) ? out.chunks : [];
  const segments = chunks
    .map(c => {
      const s = Number(c?.timestamp?.[0]) || 0;
      const e = Number(c?.timestamp?.[1]) || s;
      return { start: s, duration: Math.max(0, e - s), text: String(c?.text ?? '').trim() };
    })
    .filter(s => s.text);
  if (!segments.length && typeof out?.text === 'string' && out.text.trim()) {
    segments.push({ start: 0, duration: 0, text: out.text.trim() });
  }
  if (!segments.length) throw new Error('本地语音识别结果为空');
  return { ok: true as const, segments };
}

const errPayload = (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) });

browser.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
  // 非本组件消息不同步返回 true、也不响应——避免抢占发给其它上下文的响应。
  if (msg?.target !== 'asr-offscreen') return undefined as never;
  (async () => {
    try {
      if (msg.kind === 'transcribe') {
        const r = await transcribe(String(msg.b64 ?? ''), String(msg.model ?? ''), msg.tabId);
        return sendResponse(r);
      }
      if (msg.kind === 'preload') {
        // 设置页预下载：加载即全量下载+编译；device 回显 GPU/CPU
        await getPipeline(String(msg.model ?? ''));
        return sendResponse({ ok: true, device: lastDevice });
      }
      return sendResponse({ ok: false, error: 'unknown kind' });
    } catch (e) {
      sendResponse(errPayload(e));
    }
  })();
  return true; // 异步响应
});
