import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchBilibiliAudio, splitFmp4, transcribeWhisper, transcribeBilibiliAudio, makeTestWav, testAsrEndpoint } from '../lib/asr/bilibili';
import { defaultFetchTranscript } from '../lib/summarize-service';
import { DEFAULT_SETTINGS } from '../lib/settings';
import type { Settings } from '../lib/types';

const playurlJson = (audios: any[], extra: any = {}) => ({
  ok: true, json: async () => ({ code: 0, data: { timelength: 120_000, dash: { audio: audios }, ...extra } }),
});

describe('fetchBilibiliAudio', () => {
  it('选最低码率音频流并下载；duration 取自 timelength', async () => {
    const fetcher = vi.fn(async (url: any, init: any) => {
      const u = String(url);
      if (u.includes('/playurl')) {
        expect(u).toContain('platform=pc'); // html5 平台只给 durl 不给 DASH——必须 pc
        return playurlJson([
          { bandwidth: 132000, baseUrl: 'https://upos.bilivideo.com/high.m4a' },
          { bandwidth: 66000, baseUrl: 'https://upos.bilivideo.com/low.m4a' },
        ]) as any;
      }
      expect(u).toBe('https://upos.bilivideo.com/low.m4a'); // 低码率优先
      expect(init.referrer).toBe('https://www.bilibili.com/'); // CDN Referer 校验
      return { ok: true, blob: async () => new Blob(['audio-bytes']) } as any;
    });
    const { blob, durationSec } = await fetchBilibiliAudio('BV1', 42, fetcher as any);
    expect(blob.size).toBeGreaterThan(0);
    expect(durationSec).toBe(120);
  });

  it('baseUrl 缺失时回退 backupUrl/base_url', async () => {
    const fetcher = vi.fn(async (url: any) => {
      if (String(url).includes('/playurl')) {
        return playurlJson([{ bandwidth: 1, backupUrl: ['https://b/m.m4a'] }]) as any;
      }
      expect(String(url)).toBe('https://b/m.m4a');
      return { ok: true, blob: async () => new Blob(['a']) } as any;
    });
    const { blob } = await fetchBilibiliAudio('BV1', 1, fetcher as any);
    expect(blob.size).toBe(1);
  });

  it('前置变体无 dash.audio 时尝试后续变体', async () => {
    let playurlCalls = 0;
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/playurl')) {
        playurlCalls++;
        // 4048 两个变体都不给 dash，16 给
        if (u.includes('fnval=4048')) return { ok: true, json: async () => ({ code: 0, data: {} }) } as any;
        return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any;
      }
      return { ok: true, blob: async () => new Blob(['a']) } as any;
    });
    await fetchBilibiliAudio('BV1', 1, fetcher as any);
    expect(playurlCalls).toBe(3);
  });

  it('playurl 非 0 code → FETCH_FAILED', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ code: -404 }) }) as any);
    await expect(fetchBilibiliAudio('BV1', 1, fetcher as any)).rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });

  it('全部变体无音频 → FETCH_FAILED 且消息携带 data 键形', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ code: 0, data: { durl: [] } }) }) as any);
    await expect(fetchBilibiliAudio('BV1', 1, fetcher as any))
      .rejects.toMatchObject({ code: 'FETCH_FAILED', message: expect.stringContaining('durl') });
  });

  it('首镜像 403 → 尝试 backupUrl 备用镜像（防盗链宽严不一）', async () => {
    const tried: string[] = [];
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url); tried.push(u);
      if (u.includes('/playurl')) {
        return playurlJson([{
          bandwidth: 1,
          baseUrl: 'https://upos.bilivideo.com/dead.m4a',
          backupUrl: ['https://upos-sz-mirrorcosb.bilivideo.com/ok.m4a'],
        }]) as any;
      }
      // 第一个镜像防盗链拒绝，第二个放行
      return u.includes('dead.m4a')
        ? { ok: false, status: 403 } as any
        : { ok: true, blob: async () => new Blob(['a']) } as any;
    });
    const { blob } = await fetchBilibiliAudio('BV1', 1, fetcher as any);
    expect(blob.size).toBe(1);
    expect(tried).toContain('https://upos.bilivideo.com/dead.m4a');
    expect(tried).toContain('https://upos-sz-mirrorcosb.bilivideo.com/ok.m4a');
  });

  it('http 协议地址归一为 https', async () => {
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/playurl')) {
        return playurlJson([{ bandwidth: 1, baseUrl: 'http://upos.bilivideo.com/m.m4a' }]) as any;
      }
      expect(u).toBe('https://upos.bilivideo.com/m.m4a');
      return { ok: true, blob: async () => new Blob(['a']) } as any;
    });
    await fetchBilibiliAudio('BV1', 1, fetcher as any);
  });

  it('pageFetch（页面上下文）优先，失败再退 SW 直连', async () => {
    const calls: string[] = [];
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url); calls.push(`sw:${u}`);
      if (u.includes('/playurl')) {
        return playurlJson([{ bandwidth: 1, baseUrl: 'https://upos.bilivideo.com/a.m4a' }]) as any;
      }
      return { ok: true, blob: async () => new Blob(['sw-bytes']) } as any;
    });
    // 页面上下文 403（模拟 bilivideo 防盗链对页面也拒）→ SW 直连兜底
    const pageFetch = vi.fn(async (u: string) => { calls.push(`page:${u}`); throw new Error('HTTP 403'); });
    const { blob } = await fetchBilibiliAudio('BV1', 1, fetcher as any, pageFetch);
    expect(blob.size).toBe(8);
    expect(calls).toContain('page:https://upos.bilivideo.com/a.m4a');
    expect(calls).toContain('sw:https://upos.bilivideo.com/a.m4a');
    // 顺序：pageFetch 先于 SW 直连
    expect(calls.indexOf('page:https://upos.bilivideo.com/a.m4a'))
      .toBeLessThan(calls.indexOf('sw:https://upos.bilivideo.com/a.m4a'));
  });

  it('pageFetch 成功则不再走 SW 直连', async () => {
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/playurl')) {
        return playurlJson([{ bandwidth: 1, baseUrl: 'https://upos.bilivideo.com/a.m4a' }]) as any;
      }
      throw new Error('SW 直连不应被调用');
    });
    const pageFetch = vi.fn(async () => new Blob(['page-bytes']));
    const { blob } = await fetchBilibiliAudio('BV1', 1, fetcher as any, pageFetch);
    expect(await blob.text()).toBe('page-bytes');
    expect(pageFetch).toHaveBeenCalledTimes(1);
  });

  it('响应 cid 与请求不符 → 归属异常，拒绝下载该流', async () => {
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/playurl')) {
        // 所有变体都返回别的 cid 的数据（API 按脏 cid 给了别的视频的流）
        return {
          ok: true,
          json: async () => ({ code: 0, data: { cid: 999, timelength: 1000, dash: { audio: [{ bandwidth: 1, baseUrl: 'https://x/wrong.m4a' }] } } }),
        } as any;
      }
      return { ok: true, blob: async () => new Blob(['a']) } as any;
    });
    await expect(fetchBilibiliAudio('BV1', 42, fetcher as any)).rejects.toMatchObject({ code: 'FETCH_FAILED' });
    // 关键：绝不能下载 wrong.m4a
    expect(fetcher.mock.calls.some(c => String(c[0]).includes('wrong.m4a'))).toBe(false);
  });

  it('dash.dolby/flac 里的音频也能取到（非常规 dash.audio）', async () => {
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/playurl')) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: { cid: 1, timelength: 1000, dash: { dolby: { audio: [{ bandwidth: 1, baseUrl: 'https://x/dolby.m4a' }] } } },
          }),
        } as any;
      }
      expect(u).toBe('https://x/dolby.m4a');
      return { ok: true, blob: async () => new Blob(['a']) } as any;
    });
    const { blob } = await fetchBilibiliAudio('BV1', 1, fetcher as any);
    expect(blob.size).toBe(1);
  });

  it('常规变体全败 → WBI 签名 playurl 兜底取流', async () => {
    const urls: string[] = [];
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url); urls.push(u);
      if (u.includes('/x/player/playurl')) {
        return { ok: true, json: async () => ({ code: 0, data: { dash: { audio: [] } } }) } as any; // 常规无音频
      }
      if (u.includes('/web-interface/nav')) {
        return { ok: true, json: async () => ({ code: 0, data: { wbi_img: { img_url: 'https://i/a.png', sub_url: 'https://i/b.png' } } }) } as any;
      }
      if (u.includes('/x/player/wbi/playurl')) {
        return {
          ok: true,
          json: async () => ({ code: 0, data: { cid: 1, timelength: 1000, dash: { audio: [{ bandwidth: 1, baseUrl: 'https://x/wbi.m4a' }] } } }),
        } as any;
      }
      expect(u).toBe('https://x/wbi.m4a');
      return { ok: true, blob: async () => new Blob(['a']) } as any;
    });
    const { blob } = await fetchBilibiliAudio('BV1', 1, fetcher as any);
    expect(blob.size).toBe(1);
    expect(urls.some(u => u.includes('w_rid='))).toBe(true); // 确实走了签名请求
  });
});

describe('splitFmp4（fMP4 分片）', () => {
  // 构造 box：size(4B BE) + type(4B) + payload
  const box = (type: string, payloadLen: number) => {
    const b = new Uint8Array(8 + payloadLen);
    new DataView(b.buffer).setUint32(0, 8 + payloadLen);
    b.set([...type].map(c => c.charCodeAt(0)), 4);
    return b;
  };
  const concat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  // ftyp(100) + moov(200) + N×[moof(10) + mdat(30)]；init=316B，每媒体对 56B
  const fmp4 = (pairs: number) => concat(
    box('ftyp', 100), box('moov', 200),
    ...Array.from({ length: pairs }, () => concat(box('moof', 10), box('mdat', 30))),
  );

  it('未超限整段返回', () => {
    const buf = fmp4(4).buffer;
    const chunks = splitFmp4(buf, buf.byteLength + 1, 100);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].offsetSec).toBe(0);
  });

  it('超限按 moof 边界切片：每片带 init 段，offset 按媒体字节比例×时长', () => {
    // init=316，媒体 4×56=224B；maxBytes=372 → 每 chunk 恰装 init+1 对（316+56=372）
    const chunks = splitFmp4(fmp4(4).buffer, 372, 224);
    expect(chunks).toHaveLength(4);
    expect(chunks.map(c => c.offsetSec)).toEqual([0, 56, 112, 168]);
    for (const c of chunks) expect(c.blob.size).toBe(372);
  });

  it('首个媒体段就超限也至少带一片（防死循环）', () => {
    const chunks = splitFmp4(fmp4(4).buffer, 320, 100); // init 316 + 56 > 320
    expect(chunks.length).toBeGreaterThanOrEqual(1);
  });

  it('非 fMP4 且超限 → FETCH_FAILED', () => {
    const plain = new Uint8Array(1000); // 无合法 box
    expect(() => splitFmp4(plain.buffer, 100, 10)).toThrowError(expect.objectContaining({ code: 'FETCH_FAILED' }));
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

  it('网络层失败重试一次；二次仍败报错带端点域名', async () => {
    const fetcher = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    await expect(transcribeWhisper(audio, asrSettings, fetcher as any))
      .rejects.toMatchObject({
        code: 'FETCH_FAILED',
        message: expect.stringContaining('api.groq.com'),
      });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('首次网络失败、重试成功 → 正常返回（瞬时断流自愈）', async () => {
    let calls = 0;
    const fetcher = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new TypeError('Failed to fetch');
      return { ok: true, json: async () => ({ segments: [{ start: 0, end: 1, text: 'ok' }] }) } as any;
    });
    const r = await transcribeWhisper(audio, asrSettings, fetcher as any);
    expect(r.segments[0].text).toBe('ok');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  // retry-after: '0' 让退避为 0ms——测试不引入真实等待
  const r429 = { ok: false, status: 429, headers: { get: () => '0' }, text: async () => 'rate limited' };

  it('429 限流 → 按 Retry-After 退避后重试成功', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(r429 as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ segments: [{ start: 0, end: 1, text: 'ok' }] }) } as any);
    const r = await transcribeWhisper(audio, asrSettings, fetcher as any);
    expect(r.segments[0].text).toBe('ok');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('429 退避两轮仍限流 → FETCH_FAILED 报 429', async () => {
    const fetcher = vi.fn(async () => r429 as any);
    await expect(transcribeWhisper(audio, asrSettings, fetcher as any))
      .rejects.toMatchObject({ code: 'FETCH_FAILED', message: expect.stringContaining('429') });
    expect(fetcher).toHaveBeenCalledTimes(3); // 初次 + 2 轮退避
  });

  it('429 退避不挤占网络失败重试：先 429 后网络失败仍各按各的规则', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(r429 as any)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ text: 'ok' }) } as any);
    const r = await transcribeWhisper(audio, asrSettings, fetcher as any);
    expect(r.segments[0].text).toBe('ok');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

describe('transcribeBilibiliAudio（ASR 兜底集成）', () => {
  // cid 现在由函数内部按 view API 权威解析——所有用例都需 stub view
  const viewStub = (cid: number) => ({
    ok: true, json: async () => ({ code: 0, data: { pages: [{ cid }] } }),
  });
  // 假音频也要体积合理——120s 视频音轨最低 ~64kbps，太小会触发下载截断防线
  const audioBlob = () => new Blob([new Uint8Array(600_000)]);

  it('进度两段上报 + 产出 TranscriptResult', async () => {
    const progress = vi.fn();
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/web-interface/view')) return viewStub(42) as any;
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any;
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => audioBlob() } as any;
      return { ok: true, json: async () => ({ segments: [{ start: 0, end: 1, text: 'hi' }] }) } as any;
    });
    const t = await transcribeBilibiliAudio('BV1', 1, { asrEndpoint: 'https://e', asrApiKey: 'k', asrModel: 'm' }, fetcher as any, progress);
    expect(t.segments).toHaveLength(1);
    expect(t.trackKind).toBe('auto');
    expect(t.resolvedCid).toBe(42); // view API 权威解析值
    expect(progress).toHaveBeenCalledWith({ stage: 'asr', i: 1, n: 2 });
    expect(progress).toHaveBeenCalledWith({ stage: 'asr', i: 2, n: 2 });
  });

  it('回归：playurl 用 view 解析的 cid 而非任何外部传入的脏 cid', async () => {
    const playurlUrls: string[] = [];
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/web-interface/view')) return viewStub(777) as any;
      if (u.includes('/playurl')) { playurlUrls.push(u); return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any; }
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => audioBlob() } as any;
      return { ok: true, json: async () => ({ segments: [{ start: 0, end: 1, text: 'x' }] }) } as any;
    });
    await transcribeBilibiliAudio('BV1', 1, { asrEndpoint: 'e', asrApiKey: 'k', asrModel: 'm' }, fetcher as any);
    expect(playurlUrls.every(u => u.includes('cid=777'))).toBe(true);
  });

  it('超限音频分片转写：各片 start 叠加 offset，报 asr_chunk 进度', async () => {
    // 25MB fMP4：init + 3 段大媒体 → 24MB 上限切多片
    const box = (type: string, payloadLen: number) => {
      const b = new Uint8Array(8 + payloadLen);
      new DataView(b.buffer).setUint32(0, 8 + payloadLen);
      b.set([...type].map(c => c.charCodeAt(0)), 4);
      return b;
    };
    const concat = (...parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) { out.set(p, o); o += p.length; }
      return out;
    };
    const mdat = 13 * 1024 * 1024; // 每片 13MB：两片 26MB>24MB → 每 chunk 恰一片，共 3 片
    const big = concat(box('ftyp', 100), box('moov', 200), box('moof', 10), box('mdat', mdat), box('moof', 10), box('mdat', mdat), box('moof', 10), box('mdat', mdat));
    const progress = vi.fn();
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/web-interface/view')) return viewStub(1) as any;
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any;
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => new Blob([big]) } as any;
      // whisper：每片返回 1 条 segment
      return { ok: true, json: async () => ({ segments: [{ start: 0, end: 10, text: 'chunk' }] }) } as any;
    });
    const t = await transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'https://e', asrApiKey: 'k', asrModel: 'm' }, fetcher as any, progress);
    expect(t.segments).toHaveLength(3);
    // timelength=120s：媒体总量≈3×9MB → offset≈0/40/80，第二片 start 应 >0
    expect(t.segments[0].start).toBe(0);
    expect(t.segments[1].start).toBeGreaterThan(30);
    expect(t.segments[2].start).toBeGreaterThan(t.segments[1].start);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ stage: 'asr_chunk' }));
  });

  it('中途分片失败（配额耗尽）→ 返回已识别部分 + partial 标记', async () => {
    const box = (type: string, payloadLen: number) => {
      const b = new Uint8Array(8 + payloadLen);
      new DataView(b.buffer).setUint32(0, 8 + payloadLen);
      b.set([...type].map(c => c.charCodeAt(0)), 4);
      return b;
    };
    const concat = (...parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
      return out;
    };
    const mdat = 13 * 1024 * 1024;
    const big = concat(box('ftyp', 100), box('moov', 200), box('moof', 10), box('mdat', mdat), box('moof', 10), box('mdat', mdat), box('moof', 10), box('mdat', mdat));
    let whisperCalls = 0;
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/web-interface/view')) return viewStub(1) as any;
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any;
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => new Blob([big]) } as any;
      // whisper：第 1 片成功、第 2 片起 413 配额错
      whisperCalls++;
      if (whisperCalls === 1) {
        return { ok: true, json: async () => ({ segments: [{ start: 0, end: 10, text: 'chunk1' }] }) } as any;
      }
      return { ok: false, status: 413, text: async () => 'ASPH limit' } as any;
    });
    const t = await transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'https://e', asrApiKey: 'k', asrModel: 'm' }, fetcher as any);
    expect(t.partial).toBe(true);
    expect(t.segments).toHaveLength(1); // 只有第 1 片的内容
    expect(t.segments[0].text).toBe('chunk1');
    expect(t.coverageSec).toBe(10); // 末段终点——比失败片偏移更贴近真实覆盖
  });

  it('注入自定义转写器 → 走注入实现而非 Whisper 端点', async () => {
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/web-interface/view')) return viewStub(42) as any;
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any;
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => audioBlob() } as any;
      if (u.includes('/audio/transcriptions')) throw new Error('不应调用 Whisper 端点');
      throw new Error('unexpected ' + u);
    });
    const transcribe = vi.fn(async () => ({ segments: [{ start: 1, duration: 2, text: 'local' }], language: 'zh' }));
    const t = await transcribeBilibiliAudio('BV1', 1, { asrEndpoint: '', asrApiKey: '', asrModel: '' },
      fetcher as any, undefined, undefined, undefined, transcribe);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(t.segments[0].text).toBe('local');
    expect(t.language).toBe('zh');
  });

  it('首片就失败 → 原样抛错（无内容可降级）', async () => {
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/web-interface/view')) return viewStub(1) as any;
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }]) as any;
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => audioBlob() } as any;
      return { ok: false, status: 413, text: async () => 'quota' } as any;
    });
    await expect(transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'https://e', asrApiKey: 'k', asrModel: 'm' }, fetcher as any))
      .rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });

  it('音频体积远低于时长应有量 → 判下载截断，直接报错', async () => {
    // 600s 视频只下到 600KB（1KB/s）——连最低码率的零头都不够，必是截断
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/web-interface/view')) return viewStub(1) as any;
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }], { timelength: 600_000 }) as any;
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => audioBlob() } as any;
      throw new Error('不应走到转写: ' + u);
    });
    await expect(transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'e', asrApiKey: 'k', asrModel: 'm' }, fetcher as any))
      .rejects.toMatchObject({ code: 'FETCH_FAILED', message: expect.stringContaining('截断') });
  });

  it('回归：转写覆盖仅开头几十秒（静默残片）→ 报错而非出"纯音乐"式总结', async () => {
    // 完整大小但解码/转写只出前 39s——正是用户截图里"0:07-0:39 纯音乐"的成因
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/web-interface/view')) return viewStub(1) as any;
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }], { timelength: 600_000 }) as any;
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => new Blob([new Uint8Array(3_000_000)]) } as any;
      return { ok: true, json: async () => ({ segments: [{ start: 7, end: 39, text: 'music' }] }) } as any;
    });
    await expect(transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'e', asrApiKey: 'k', asrModel: 'm' }, fetcher as any))
      .rejects.toMatchObject({ code: 'FETCH_FAILED', message: expect.stringContaining('仅转写出前 39 秒') });
  });

  it('覆盖中度缺失（<60% 时长）→ partial + coverageSec=末段终点', async () => {
    const fetcher = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/web-interface/view')) return viewStub(1) as any;
      if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }], { timelength: 600_000 }) as any;
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => new Blob([new Uint8Array(3_000_000)]) } as any;
      return { ok: true, json: async () => ({ segments: [{ start: 0, end: 200, text: 'x' }] }) } as any;
    });
    const t = await transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'e', asrApiKey: 'k', asrModel: 'm' }, fetcher as any);
    expect(t.partial).toBe(true);
    expect(t.coverageSec).toBe(200);
  });

  // SenseVoice 类 text-only 响应：整片收成一条 0 时长段 → 长视频只剩 0:00 一个锚点。
  // 自动细切后每片起始边界成为真实锚点（这里 6 段 700KB mdat → 细切 3 片，offset≈0/120/240）
  const box = (type: string, payloadLen: number) => {
    const b = new Uint8Array(8 + payloadLen);
    new DataView(b.buffer).setUint32(0, 8 + payloadLen);
    b.set([...type].map(c => c.charCodeAt(0)), 4);
    return b;
  };
  const concat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const fineFmp4 = () => {
    const mdat = 700 * 1024;
    const pairs = Array.from({ length: 6 }, () => [box('moof', 10), box('mdat', mdat)]).flat();
    return concat(box('ftyp', 100), box('moov', 200), ...pairs);
  };
  const fineFetcher = () => vi.fn(async (url: any) => {
    const u = String(url);
    if (u.includes('/web-interface/view')) return viewStub(1) as any;
    if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }], { timelength: 360_000 }) as any;
    if (u === 'https://x/m.m4a') return { ok: true, blob: async () => new Blob([fineFmp4()]) } as any;
    throw new Error('unexpected ' + u);
  });

  it('无时间戳响应（text-only 端点）→ 自动细切分片补回真实锚点', async () => {
    const transcribe = vi.fn(async () => ({ segments: [{ start: 0, duration: 0, text: '整段文本' }] }));
    const t = await transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'e', asrApiKey: 'k', asrModel: 'm' }, fineFetcher() as any,
      undefined, undefined, undefined, transcribe);
    expect(transcribe).toHaveBeenCalledTimes(4); // 初片作废 + 细切 3 片
    expect(t.segments).toHaveLength(3);
    expect(t.segments[0].start).toBe(0);
    expect(t.segments[1].start).toBeGreaterThan(100);
    expect(t.segments[2].start).toBeGreaterThan(t.segments[1].start);
  });

  it('响应带时间戳 → 不触发细切（每片一转写）', async () => {
    const transcribe = vi.fn(async () => ({ segments: [{ start: 0, duration: 300, text: 'timed' }] }));
    const t = await transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'e', asrApiKey: 'k', asrModel: 'm' }, fineFetcher() as any,
      undefined, undefined, undefined, transcribe);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(t.segments).toHaveLength(1);
    expect(t.segments[0].duration).toBe(300);
  });

  // 3 片夹具：13MB mdat × 3 → 24MB 上限切成 3 片
  const bigFmp4 = () => {
    const mdat = 13 * 1024 * 1024;
    const pairs = Array.from({ length: 3 }, () => [box('moof', 10), box('mdat', mdat)]).flat();
    return concat(box('ftyp', 100), box('moov', 200), ...pairs);
  };
  const bigFetcher = () => vi.fn(async (url: any) => {
    const u = String(url);
    if (u.includes('/web-interface/view')) return viewStub(1) as any;
    if (u.includes('/playurl')) return playurlJson([{ bandwidth: 1, baseUrl: 'https://x/m.m4a' }], { timelength: 120_000 }) as any;
    if (u === 'https://x/m.m4a') return { ok: true, blob: async () => new Blob([bigFmp4()]) } as any;
    throw new Error('unexpected ' + u);
  });
  // 转写计时器：记录并发峰值，验证批并发/串行行为
  const concurrencyProbe = () => {
    let inFlight = 0, maxConcurrent = 0;
    const transcribe = vi.fn(async () => {
      inFlight++; maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      return { segments: [{ start: 0, duration: 10, text: 'x' }] };
    });
    return { transcribe, max: () => maxConcurrent };
  };

  it('非 Groq 端点：分片并发转写（吞吐优先）且输出顺序不乱', async () => {
    const { transcribe, max } = concurrencyProbe();
    const t = await transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'https://api.siliconflow.cn/v1', asrApiKey: 'k', asrModel: 'm' },
      bigFetcher() as any, undefined, undefined, undefined, transcribe);
    expect(t.segments).toHaveLength(3);
    expect(max()).toBeGreaterThan(1); // 并发批生效
    expect(t.segments[0].start).toBe(0);
    expect(t.segments[1].start).toBeGreaterThan(0); // 顺序合并 + offset 叠加
    expect(t.segments[2].start).toBeGreaterThan(t.segments[1].start);
  });

  it('Groq 端点：保串行（RPM 限流保护）', async () => {
    const { transcribe, max } = concurrencyProbe();
    await transcribeBilibiliAudio('BV1', 1,
      { asrEndpoint: 'https://api.groq.com/openai/v1', asrApiKey: 'k', asrModel: 'm' },
      bigFetcher() as any, undefined, undefined, undefined, transcribe);
    expect(max()).toBe(1); // 串行 + 间隔限速
  }, 10_000); // Groq 路径两片间 800ms 真实间隔
});

describe('defaultFetchTranscript：NO_CAPTIONS → ASR 兜底', () => {
  afterEach(() => vi.unstubAllGlobals());

  // 完整链路 stub：player/v2 无字幕 → wbi 也无 → playurl → 音频 → whisper
  const stubBilibiliNoCaps = () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: any) => {
      const u = String(url); calls.push(u);
      if (u.includes('/web-interface/view')) {
        return { ok: true, json: async () => ({ code: 0, data: { pages: [{ cid: 42 }] } }) } as any;
      }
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
      if (u === 'https://x/m.m4a') return { ok: true, blob: async () => new Blob([new Uint8Array(600_000)]) } as any;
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

describe('makeTestWav / testAsrEndpoint（设置页测试连接）', () => {
  it('WAV 结构：RIFF/WAVE 头 + 16bit 单声道数据块', async () => {
    const blob = makeTestWav(0.5);
    const dv = new DataView(await blob.arrayBuffer());
    const s = (o: number, n: number) => String.fromCharCode(...new Uint8Array(dv.buffer, o, n));
    expect(s(0, 4)).toBe('RIFF');
    expect(s(8, 4)).toBe('WAVE');
    expect(s(12, 4)).toBe('fmt ');
    expect(s(36, 4)).toBe('data');
    expect(dv.getUint16(22, true)).toBe(1); // 单声道
    expect(dv.getUint32(24, true)).toBe(16000);
    expect(dv.getUint16(34, true)).toBe(16); // 16bit
    expect(dv.getUint32(40, true)).toBe(16000 * 0.5 * 2);
    expect(blob.size).toBe(44 + 16000 * 0.5 * 2);
  });

  const cfg = { asrEndpoint: 'https://e/v1', asrApiKey: 'k', asrModel: 'm' };

  it('200 → 连接成功（含主机名）', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, status: 200, text: async () => '{"text":""}' })) as any;
    const r = await testAsrEndpoint(cfg, fetcher);
    expect(r).toContain('连接成功');
    expect(r).toContain('e');
    // 请求形状：multipart 到 /audio/transcriptions，带 Bearer
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toBe('https://e/v1/audio/transcriptions');
    expect((init.headers as any).Authorization).toBe('Bearer k');
    expect((init.body as FormData).get('model')).toBe('m');
  });

  it('401/403 → 密钥无效提示', async () => {
    const fetcher = vi.fn(async () => ({ ok: false, status: 401, text: async () => 'bad key' })) as any;
    await expect(testAsrEndpoint(cfg, fetcher)).rejects.toThrow('密钥无效');
  });

  it('404 → 端点路径提示（/v1 结尾）', async () => {
    const fetcher = vi.fn(async () => ({ ok: false, status: 404, text: async () => 'nf' })) as any;
    await expect(testAsrEndpoint(cfg, fetcher)).rejects.toThrow('/v1');
  });

  it('其它错误 → HTTP 码 + 响应体片段（模型名错的诊断信息在里面）', async () => {
    const fetcher = vi.fn(async () => ({ ok: false, status: 400, text: async () => 'model xxx does not exist' })) as any;
    await expect(testAsrEndpoint(cfg, fetcher)).rejects.toThrow('model xxx does not exist');
  });

  it('网络层失败 → 无法连接 + 主机名', async () => {
    const fetcher = vi.fn(async () => { throw new TypeError('Failed to fetch'); }) as any;
    await expect(testAsrEndpoint(cfg, fetcher)).rejects.toThrow('无法连接');
  });

  it('端点地址无效 → 直接报错不发请求', async () => {
    const fetcher = vi.fn();
    await expect(testAsrEndpoint({ asrEndpoint: '::bad', asrApiKey: 'k', asrModel: 'm' }, fetcher as any))
      .rejects.toThrow('端点地址无效');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
