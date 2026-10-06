import { describe, it, expect, vi, beforeAll } from 'vitest';

// offscreen/asr.ts 的合同测试：监听器必须从 msg.prompt 拆包——
// createOffscreenSender 发送 {target, kind, prompt}，载荷全在 prompt 里。
// （此前顶层读 msg.b64 导致音频恒为空，模型档也静默兜底成 whisper-base）

const onMessage = { addListener: vi.fn() };
const sendMessage = vi.fn(async () => ({}));
vi.mock('wxt/browser', () => ({
  browser: { runtime: { onMessage, sendMessage, getURL: (p: string) => p } },
}));
vi.mock('@huggingface/transformers', () => ({
  env: { backends: { onnx: {} }, allowLocalModels: true },
  pipeline: vi.fn(async () => async () => ({ chunks: [] })),
}));

let handler: (msg: any, sender: any, sendResponse: (r: any) => void) => unknown;
beforeAll(async () => {
  await import('../entrypoints/offscreen/asr');
  handler = onMessage.addListener.mock.calls[0][0] as any;
});

const invoke = (msg: any) => new Promise<any>((resolve) => {
  const ret = handler(msg, {}, resolve);
  if (ret !== true) resolve(undefined); // 同步返回=不响应
});

describe('asr offscreen 监听器', () => {
  it('非本组件消息（其他 target）不响应', async () => {
    expect(await invoke({ target: 'nano-offscreen', kind: 'x' })).toBeUndefined();
  });

  it('transcribe：prompt 缺 b64 → 明确空载荷错误', async () => {
    const r = await invoke({ target: 'asr-offscreen', kind: 'transcribe', prompt: {} });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/音频数据为空/);
  });

  it('transcribe：b64 从 prompt 正确拆出（进到解码阶段才失败）', async () => {
    // node 环境无 AudioContext——若在解码处失败，证明 b64 已送达而非载荷缺失
    const r = await invoke({
      target: 'asr-offscreen', kind: 'transcribe',
      prompt: { b64: 'QUJD', model: 'whisper-base', tabId: 1, device: 'wasm' },
    });
    expect(r.ok).toBe(false);
    expect(r.error).not.toMatch(/音频数据为空/);
    expect(r.error).toMatch(/AudioContext/);
  });

  it('preload：pipeline 加载成功回 ok + device', async () => {
    const r = await invoke({
      target: 'asr-offscreen', kind: 'preload',
      prompt: { model: 'whisper-base', device: 'wasm' },
    });
    expect(r.ok).toBe(true);
    expect(r.device).toBe('wasm');
  });
});
