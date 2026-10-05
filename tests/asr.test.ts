import { describe, it, expect, vi, afterEach } from 'vitest';
import { ASR_MAX_BYTES, fetchBilibiliAudio, transcribeWhisper, transcribeBilibiliAudio } from '../lib/asr/bilibili';
import { defaultFetchTranscript } from '../lib/summarize-service';
import { DEFAULT_SETTINGS } from '../lib/settings';
import type { Settings } from '../lib/types';

const playurlJson = (audios: any[]) => ({
  ok: true, json: async () => ({ code: 0, data: { dash: { audio: audios } } }),
});

describe('fetchBilibiliAudio', () => {
  it('选最低码率音频流并下载', async () => {
    const fetcher = vi.fn(async (url: any, init: any) => {
      const u = String(url);
      if (u.includes('/playurl')) {
        return playurlJson([
          { bandwidth: 132000, baseUrl: 'https://upos.bilivideo.com/high.m4a' },
          { bandwidth: 66000, baseUrl: 'https://upos.bilivideo.com/low.m4a' },
        ]) as any;
      }
      expect(u).toBe('https://upos.bilivideo.com/low.m4a'); // 低码率优先
      expect(init.referrer).toBe('https://www.bilibili.com/'); // CDN Referer 校验
      return { ok: true, blob: async () => new Blob(['audio-bytes']) } as any;
    });
    const blob = await fetchBilibiliAudio('BV1', 42, fetcher as any);
    expect(blob.size).toBeGreaterThan(0);
  });

  it('playurl 非 0 code → FETCH_FAILED', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ code: -404 }) }) as any);
    await expect(fetchBilibiliAudio('BV1', 1, fetcher as any)).rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });

  it('无音频流 → FETCH_FAILED', async () => {
    const fetcher = vi.fn(async () => playurlJson([]) as any);
    await expect(fetchBilibiliAudio('BV1', 1, fetcher as any)).rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });

  it('音频超过大小上限 → FETCH_FAILED（不浪费 ASR 请求）', async () => {
    const fetcher = vi.fn(async (url: any) => {
      if (String(url).includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any;
      return { ok: true, blob: async () => ({ size: ASR_MAX_BYTES + 1 }) } as any;
    });
    await expect(fetchBilibiliAudio('BV1', 1, fetcher as any)).rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });
});

describe('transcribeWhisper', () => {
  const asrSettings: Pick<Settings, 'asrEndpoint' | 'asrApiKey' | 'asrModel'> = {
    asrEndpoint: 'https://api.groq.com/openai/v1/', asrApiKey: 'gsk_x', asrModel: 'whisper-large-v3-turbo',
  };
  const audio = new Blob(['x']);

  it('verbose_json segments 映射为 TranscriptSegment', async () => {
    const fetcher = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toBe('https://api.groq.com/openai/v1/audio/transcriptions'); // 尾部斜杠已剥
      expect(init.headers.Authorization).toBe('Bearer gsk_x');
      return {
        ok: true,
        json: async () => ({
          language: 'zh',
          segments: [
            { start: 0, end: 4.5, text: '  第一句 ' },
            { start: 4.5, end: 9, text: '第二句' },
            { start: 9, end: 10, text: ' ' }, // 空文本滤掉
          ],
        }),
      } as any;
    });
    const r = await transcribeWhisper(audio, asrSettings, fetcher as any);
    expect(r.language).toBe('zh');
    expect(r.segments).toEqual([
      { start: 0, duration: 4.5, text: '第一句' },
      { start: 4.5, duration: 4.5, text: '第二句' },
    ]);
  });

  it('端点只返回整段 text 时退化为单段', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ text: '全文' }) }) as any);
    const r = await transcribeWhisper(audio, asrSettings, fetcher as any);
    expect(r.segments).toEqual([{ start: 0, duration: 0, text: '全文' }]);
  });

  it('识别结果为空 → NO_CAPTIONS', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as any);
    await expect(transcribeWhisper(audio, asrSettings, fetcher as any)).rejects.toMatchObject({ code: 'NO_CAPTIONS' });
  });

  it('非 2xx → FETCH_FAILED 带状态码', async () => {
    const fetcher = vi.fn(async () => ({ ok: false, status: 401, text: async () => 'bad key' }) as any);
    await expect(transcribeWhisper(audio, asrSettings, fetcher as any))
      .rejects.toMatchObject({ code: 'FETCH_FAILED', message: expect.stringContaining('401') });
  });
});

describe('transcribeBilibiliAudio（ASR 兜底集成）', () => {
  it('进度两段上报 + 产出 TranscriptResult', async () => {
    const progress = vi.fn();
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any;
      if (u.includes('bilivideo') || u === 'https://x/m.m4a') return { ok: true, blob: async () => new Blob(['a']) } as any;
      return { ok: true, json: async () => ({ segments: [{ start: 0, end: 1, text: 'hi' }] }) } as any;
    });
    const t = await transcribeBilibiliAudio('BV1', 42, { asrEndpoint: 'https://e', asrApiKey: 'k', asrModel: 'm' }, fetcher as any, progress);
    expect(t.segments).toHaveLength(1);
    expect(t.trackKind).toBe('auto');
    expect(progress).toHaveBeenCalledWith({ stage: 'asr', i: 1, n: 2 });
    expect(progress).toHaveBeenCalledWith({ stage: 'asr', i: 2, n: 2 });
  });
});

describe('defaultFetchTranscript：NO_CAPTIONS → ASR 兜底', () => {
  afterEach(() => vi.unstubAllGlobals());

  // 完整链路 stub：player/v2 无字幕 → wbi 也无 → playurl → 音频 → whisper
  const stubBilibiliNoCaps = () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: any) => {
      const u = String(url); calls.push(u);
      if (u.includes('/x/player/v2')) {
        return { ok: true, json: async () => ({ code: 0, data: { title: 'T', subtitle: { subtitles: [] } } }) } as any;
      }
      if (u.includes('/web-interface/nav')) {
        return { ok: true, json: async () => ({ code: 0, data: { wbi_img: { img_url: 'https://i/a.png', sub_url: 'https://i/b.png' } } }) } as any;
      }
      if (u.includes('/x/player/wbi/v2')) {
        return { ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) } as any;
      }
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any;
      if (u.includes('/audio/transcriptions')) {
        return { ok: true, json: async () => ({ segments: [{ start: 0, end: 1, text: 'ASR字幕' }] }) } as any;
      }
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => new Blob(['a']) } as any;
      throw new Error('unexpected ' + u);
    }));
    return calls;
  };

  it('asrEnabled + key → 走 ASR 拿到 segments', async () => {
    stubBilibiliNoCaps();
    const settings: Settings = {
      ...DEFAULT_SETTINGS, asrEnabled: true,
      asrEndpoint: 'https://api.groq.com/openai/v1', asrApiKey: 'gsk_x', asrModel: 'whisper-large-v3-turbo',
    };
    const progress = vi.fn();
    const t = await defaultFetchTranscript({ source: 'bilibili', videoId: 'BV9', cid: 42, p: 1 }, settings, progress);
    expect(t.segments[0].text).toBe('ASR字幕');
    expect(t.resolvedCid).toBe(42); // cid 规范化不受影响
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ stage: 'asr' }));
  });

  it('asrEnabled 关闭 → NO_CAPTIONS 原样抛出', async () => {
    stubBilibiliNoCaps();
    const settings: Settings = { ...DEFAULT_SETTINGS, asrEnabled: false };
    await expect(defaultFetchTranscript({ source: 'bilibili', videoId: 'BV9', cid: 42, p: 1 }, settings))
      .rejects.toMatchObject({ code: 'NO_CAPTIONS' });
  });

  it('asrEnabled 但无 key → NO_CAPTIONS 原样抛出（不空跑 playurl）', async () => {
    const calls = stubBilibiliNoCaps();
    const settings: Settings = {
      ...DEFAULT_SETTINGS, asrEnabled: true, asrApiKey: '',
      asrEndpoint: 'https://api.groq.com/openai/v1', asrModel: 'm',
    };
    await expect(defaultFetchTranscript({ source: 'bilibili', videoId: 'BV9', cid: 42, p: 1 }, settings))
      .rejects.toMatchObject({ code: 'NO_CAPTIONS' });
    expect(calls.some(u => u.includes('playurl'))).toBe(false);
  });
});
