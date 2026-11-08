import { describe, it, expect, vi } from 'vitest';
import { fetchYoutubeCaptions, type YoutubeCascadeDeps } from '../lib/youtube-cascade';

const _seg = (text = 'x') => ({ start: 0, duration: 1, text });
const json3Body = JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'hello' }] }] });
const srv3Body = '<?xml version="1.0"?><timedtext><body><text start="0.5" dur="1">hi</text></body></timedtext>';
const KEY = 'AIzaFakeKey';
const PAGE_HTML = `"INNERTUBE_API_KEY":"${KEY}","INNERTUBE_CLIENT_VERSION":"2.20240101"`;

const track = { baseUrl: 'https://www.youtube.com/api/timedtext?v=V&lang=en', languageCode: 'en' };
const pr = (over: any = {}) => ({
  videoDetails: { videoId: 'V', title: 'T' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [track] } },
  ...over,
});
const prWithGt = () => ({
  ...pr(),
  engagementPanels: [{
    engagementPanelSectionListRenderer: {
      content: { continuationItemRenderer: { continuationEndpoint: { getTranscriptEndpoint: { params: 'P1' } } } },
    },
  }],
});
const gtResp = {
  actions: [{
    updateEngagementPanelAction: {
      content: { transcriptRenderer: { body: { transcriptBodyRenderer: { cueGroups: [{
        transcriptCueGroupRenderer: { cues: [{ transcriptCueRenderer: { cue: { simpleText: 'gtline' }, startMs: '0', durationMs: '1000' } }] },
      }] } } } },
    },
  }],
};

function res(ok: boolean, body: string | object = '', status = 200) {
  return {
    ok, status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  } as Response;
}

function deps(over: Partial<YoutubeCascadeDeps> = {}): YoutubeCascadeDeps {
  return {
    fetch: vi.fn(async () => res(false, '', 404)) as any,
    pageHtml: PAGE_HTML,
    fetchPageHtml: async () => PAGE_HTML,
    probeValue: async () => null,
    timedtextUrls: () => [],
    borrowPlayerCaptions: async () => ({}),
    buildTag: 'bTEST',
    ...over,
  };
}

describe('fetchYoutubeCaptions cascade', () => {
  it('① timedtext 直抓成功即止', async () => {
    const f = vi.fn(async (_u: any) => res(true, json3Body));
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({ fetch: f as any }));
    expect(r.segments).toHaveLength(1);
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0][0])).toContain('fmt=json3');
    expect(r.track).toEqual(track);
    expect(r.route).toBe('tt');
  });

  it('E5：①tt 与②gt 并行（两路都可用时并发发起，tt 优先）', async () => {
    let inFlight = 0, maxInFlight = 0;
    const f = vi.fn(async (u: any) => {
      const us = String(u);
      if (us.includes('timedtext') || us.includes('get_transcript')) {
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(r => setTimeout(r, 5));
        inFlight--;
        return us.includes('timedtext') ? res(true, json3Body) : res(true, gtResp);
      }
      return res(false, '', 404);
    });
    const r = await fetchYoutubeCaptions('V', prWithGt(), 'en', deps({ fetch: f as any, parallelFirstStages: true }));
    expect(r.route).toBe('tt'); // tt 优先
    expect(r.segments).toHaveLength(1);
    expect(maxInFlight).toBe(2); // 两路并发在飞
  });

  it('tt 空 body → ② get_transcript 成功', async () => {
    const f = vi.fn(async (u: any, _o: any) =>
      String(u).includes('timedtext') ? res(true, '') : res(true, gtResp));
    const r = await fetchYoutubeCaptions('V', prWithGt(), 'en', deps({ fetch: f as any }));
    expect(r.segments[0]?.text).toBe('gtline');
    expect(String(f.mock.calls[1][0])).toContain('get_transcript');
    expect(r.capFetchError).toContain('tt:empty');
    expect(r.route).toBe('gt');
  });

  it('gt 无 params → ③ 截获响应体（srv3 XML）', async () => {
    const f = vi.fn(async () => res(true, '')); // tt:empty；后续不该再发请求
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({
      fetch: f as any,
      borrowPlayerCaptions: async () => ({ body: srv3Body }),
    }));
    expect(r.segments).toEqual([{ start: 0.5, duration: 1, text: 'hi' }]);
    expect(f).toHaveBeenCalledTimes(1); // 截获路径零额外请求
    expect(r.capFetchError).toContain('gt:no-params/key:dom');
    expect(r.route).toBe('pot-captured');
  });

  it('③ 截获 body 是 json3 也解析', async () => {
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({
      fetch: vi.fn(async () => res(true, '')) as any,
      borrowPlayerCaptions: async () => ({ body: json3Body }),
    }));
    expect(r.segments).toHaveLength(1);
  });

  it('无截获 body → pot URL 重抓', async () => {
    const pot = 'https://www.youtube.com/api/timedtext?v=V&pot=TOK&lang=en';
    const f = vi.fn(async (u: any) =>
      String(u).includes('pot=') ? res(true, json3Body) : res(true, ''));
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({
      fetch: f as any,
      borrowPlayerCaptions: async () => ({ url: pot }),
    }));
    expect(r.segments).toHaveLength(1);
  });

  it('③ 资源计时兜底找 pot URL（borrow 返回空）', async () => {
    const pot = 'https://www.youtube.com/api/timedtext?v=V&pot=X&lang=en';
    const f = vi.fn(async (u: any) =>
      String(u).includes('pot=') ? res(true, json3Body) : res(true, ''));
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({
      fetch: f as any,
      timedtextUrls: () => [pot],
    }));
    expect(r.segments).toHaveLength(1);
  });

  it('④ 前三路全死 → ANDROID 客户端轮换成功', async () => {
    const droidPr = { captions: { playerCaptionsTracklistRenderer: { captionTracks: [{
      baseUrl: 'https://t/droid', languageCode: 'en', kind: 'asr' }] } } };
    const f = vi.fn(async (u: any, _o: any) => {
      const us = String(u);
      if (us.includes('timedtext')) return res(true, '');
      if (us.includes('/player?')) return res(true, droidPr);
      if (us === 'https://t/droid?fmt=json3') return res(true, json3Body);
      return res(false, '', 404);
    });
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({ fetch: f as any }));
    expect(r.segments).toHaveLength(1);
    expect(r.track?.kind).toBe('asr');
    expect(r.capFetchError).not.toContain('droid:');
    expect(r.route).toBe('droid');
  });

  it('全路失败 → 汇总诊断标记', async () => {
    const f = vi.fn(async () => res(false, '', 500));
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({
      fetch: f as any,
      borrowPlayerCaptions: async () => ({}),
    }));
    expect(r.segments).toEqual([]);
    expect(r.capFetchError).toContain('bTEST');
    expect(r.capFetchError).toContain('tt:HTTP500');
    expect(r.capFetchError).toContain('gt:no-params');
    expect(r.capFetchError).toContain('pot:no-url');
    expect(r.capFetchError).toContain('droid:req-fail');
    expect(r.capFetchError).toContain('mweb:req-fail');
    expect(r.route).toBe('none');
  });

  it('客户端有响应但无轨 → STATUS-no-caps 标记', async () => {
    const f = vi.fn(async (u: any) =>
      String(u).includes('timedtext') ? res(true, '') :
      String(u).includes('/player?') ? res(true, { playabilityStatus: { status: 'LOGIN_REQUIRED' } }) :
      res(false, '', 404));
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({ fetch: f as any }));
    expect(r.segments).toEqual([]);
    expect(r.capFetchError).toContain('droid:LOGIN_REQUIRED-no-caps');
    expect(r.capFetchError).toContain('ios:LOGIN_REQUIRED-no-caps');
  });

  it('apiKey 缺失（三源皆空）→ key:none', async () => {
    const f = vi.fn(async () => res(true, ''));
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({
      fetch: f as any,
      pageHtml: '<html>nothing</html>',
      fetchPageHtml: async () => 'still nothing',
      probeValue: async () => null,
    }));
    expect(r.capFetchError).toContain('key:none');
    // 无 apiKey → 不尝试 gt 请求和客户端轮换
    expect(f.mock.calls.filter(([u]: any) => String(u).includes('youtubei'))).toHaveLength(0);
  });

  it('pickedTrack 优先于语言偏好自动选择', async () => {
    const zhTrack = { baseUrl: 'https://www.youtube.com/api/timedtext?v=V&lang=zh', languageCode: 'zh-CN' };
    const pr2 = pr({
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [track, zhTrack] } },
    });
    const f = vi.fn(async (u: any) =>
      String(u).includes('lang=zh') ? res(true, json3Body) : res(true, ''));
    // lang='en' 会自动选 en 轨，pickedTrack=zh 应覆盖
    const r = await fetchYoutubeCaptions('V', pr2, 'en', deps({ fetch: f as any }), zhTrack);
    expect(r.segments).toHaveLength(1);
    expect(r.track).toEqual(zhTrack);
    expect(String(f.mock.calls[0][0])).toContain('lang=zh');
  });

  it('pickedTrack 的 languageCode 贯穿客户端轮换选择', async () => {
    const zhTrack = { baseUrl: 'https://t/zh', languageCode: 'zh-CN' };
    const droidPr = { captions: { playerCaptionsTracklistRenderer: { captionTracks: [
      { baseUrl: 'https://t/en', languageCode: 'en' },
      { baseUrl: 'https://t/zh', languageCode: 'zh-CN' },
    ] } } };
    const f = vi.fn(async (u: any) => {
      const us = String(u);
      if (us.includes('timedtext')) return res(true, '');
      if (us.includes('/player?')) return res(true, droidPr);
      if (us === 'https://t/zh?fmt=json3') return res(true, json3Body);
      return res(false, '', 404);
    });
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({ fetch: f as any }), zhTrack);
    expect(r.segments).toHaveLength(1);
    expect(r.track?.languageCode).toBe('zh-CN');
  });

  it('无字幕轨 → 直接进入后续路径', async () => {
    const f = vi.fn(async () => res(true, ''));
    const r = await fetchYoutubeCaptions('V', { videoDetails: { videoId: 'V' } }, 'en', deps({ fetch: f as any }));
    expect(r.track).toBeNull();
    expect(r.segments).toEqual([]);
  });

  it('探针优先：pageHtml 为空且探针给到 key 时不抓整页 DOM', async () => {
    const fetchPageHtml = vi.fn(async () => { throw new Error('should not fetch full page'); });
    const probeValue = vi.fn(async (name: string) =>
      name === 'ytcfgApiKey' ? KEY : name === 'ytcfgClientVersion' ? '2.20240101' : null);
    const f = vi.fn(async (u: any) => (String(u).includes('timedtext') ? res(true, '') : res(false, '', 404)));
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({ fetch: f as any, pageHtml: '', fetchPageHtml, probeValue }));
    expect(fetchPageHtml).not.toHaveBeenCalled();
    expect(r.capFetchError).toContain('gt:no-params/key:probe');
  });

  it('自定义客户端清单生效，lastGood 客户端优先尝试', async () => {
    const clients = [
      { tag: 'x1', name: 'ANDROID', ver: '1.1', id: '3', extra: {} },
      { tag: 'x2', name: 'IOS', ver: '2.2', id: '5', extra: {} },
    ];
    const droidPr = { captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://t/x', languageCode: 'en' }] } } };
    const playerCalls: any[] = [];
    const f = vi.fn(async (u: any, o: any) => {
      const us = String(u);
      if (us.includes('timedtext')) return res(true, '');
      if (us.includes('/player?')) { playerCalls.push(o); return res(true, droidPr); }
      if (us === 'https://t/x?fmt=json3') return res(true, json3Body);
      return res(false, '', 404);
    });
    const r = await fetchYoutubeCaptions('V', pr(), 'en', deps({ fetch: f as any, clients, lastGoodTag: 'x2' }));
    expect(r.segments).toHaveLength(1);
    expect(r.route).toBe('x2');
    // lastGood=x2 应排在首位，首个 /player 请求用其 client 版本
    expect(playerCalls[0].headers['X-YouTube-Client-Version']).toBe('2.2');
  });
});
