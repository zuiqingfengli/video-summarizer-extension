import { describe, it, expect, vi } from 'vitest';
import { transcribeLocalChunk } from '../lib/asr/local';

// 本地 ASR 的 SW 侧客户端：offscreen 消息封送的边界校验。
// offscreen 内部（transformers.js/WebGPU）不在单测覆盖——测的是消息载荷与错误映射。

describe('transcribeLocalChunk', () => {
  it('Blob → b64 + model + tabId 封送；响应 segments 映射为 TranscriptSegment', async () => {
    const send = vi.fn(async (_kind: string, payload: any) => {
      const bytes = Uint8Array.from(atob(payload.b64), c => c.charCodeAt(0));
      expect(Array.from(bytes)).toEqual([1, 2, 3, 4]); // b64 往返无损
      expect(payload.model).toBe('whisper-base');
      expect(payload.tabId).toBe(7);
      expect(payload.device).toBe('webgpu'); // 设备选择透传到 offscreen
      return {
        ok: true, language: 'zh',
        segments: [
          { start: 1.5, duration: 2, text: '  你好  ' },
          { start: 3, duration: 1, text: '  ' }, // 空白过滤
        ],
      };
    });
    const r = await transcribeLocalChunk(new Blob([new Uint8Array([1, 2, 3, 4])]), 'whisper-base', 7, 'webgpu', 'zh', send);
    expect(send).toHaveBeenCalledWith('transcribe', expect.objectContaining({ lang: 'zh' }));
    expect(r.segments).toEqual([{ start: 1.5, duration: 2, text: '你好' }]);
    expect(r.language).toBe('zh');
  });

  it('offscreen 返回 ok:false → FETCH_FAILED 带错误文本', async () => {
    const send = vi.fn(async () => ({ ok: false, error: '模型下载失败' }));
    await expect(transcribeLocalChunk(new Blob(['x']), 'whisper-base', 1, undefined, undefined, send))
      .rejects.toMatchObject({ code: 'FETCH_FAILED', message: expect.stringContaining('模型下载失败') });
  });

  it('send 裸拒绝（offscreen 通道死亡）→ 包装为带前缀的 FETCH_FAILED', async () => {
    const send = vi.fn(async () => { throw new Error('message channel closed'); });
    await expect(transcribeLocalChunk(new Blob(['x']), 'whisper-base', 1, undefined, undefined, send))
      .rejects.toMatchObject({ code: 'FETCH_FAILED', message: expect.stringContaining('本地语音识别失败') });
  });

  it('ok:true 但 segments 为空 → NO_CAPTIONS', async () => {
    const send = vi.fn(async () => ({ ok: true, segments: [] }));
    await expect(transcribeLocalChunk(new Blob(['x']), 'whisper-base', 1, undefined, undefined, send))
      .rejects.toMatchObject({ code: 'NO_CAPTIONS' });
  });
});
