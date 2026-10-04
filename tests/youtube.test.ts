import { describe, it, expect } from 'vitest';
import {
  parseJson3, extractJsonObject, getCaptionTracks, pickTrack,
  fetchYouTubeTranscript, json3Url, getTranscriptParams, parseGetTranscript,
  parseTimedXml,
  type CaptionTrack,
} from '../lib/extractors/youtube';
import { VideoSummaryError, type ErrorCode } from '../lib/types';

async function expectErr(p: Promise<any>, code: ErrorCode, msgPart?: string) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(VideoSummaryError);
    expect((e as VideoSummaryError).code).toBe(code);
    if (msgPart) expect((e as Error).message).toContain(msgPart);
    return;
  }
  throw new Error('expected promise to reject');
}

const json3 = { events: [
  { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'hello ' }, { utf8: 'world' }] },
  { tStartMs: 3500, dDurationMs: 500 },                      // 无 segs → 跳过
  { tStartMs: 4000, dDurationMs: 1000, segs: [{ utf8: 'next\nline' }] },
]};

describe('parseJson3', () => {
  it('maps events to segments', () => {
    const segs = parseJson3(json3);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toEqual({ start: 1, duration: 2, text: 'hello world' });
    expect(segs[1].text).toBe('next line');
  });
  it('handles empty', () => { expect(parseJson3({})).toEqual([]); });
  it('degrades on non-array events and segs', () => {
    expect(parseJson3({ events: 'nope' })).toEqual([]);
    expect(parseJson3({ events: [{ tStartMs: 0, segs: 'nope' }] })).toEqual([]);
    expect(parseJson3(null)).toEqual([]);
  });
});

describe('parseTimedXml', () => {
  const srv3 = `<?xml version="1.0" encoding="utf-8"?><timedtext format="3"><body><p t="1000" d="2000">ignored-p</p><text start="1.0" dur="2.0">hello &amp; welcome</text><text start="4.5" dur="0.8">say &lt;hi&gt; now</text></body></timedtext>`;
  const transcriptXml = `<transcript><text start="0.5" dur="1.25">first line</text><text start="2" dur="1">second&#39;s line</text><text dur="1">no-start-skipped</text><text start="9" dur="1">   </text></transcript>`;
  it('parses srv3 text elements with entity decoding', () => {
    const segs = parseTimedXml(srv3);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toEqual({ start: 1, duration: 2, text: 'hello & welcome' });
    expect(segs[1].text).toBe('say <hi> now');
  });
  it('parses classic transcript xml, skips no-start and blank', () => {
    const segs = parseTimedXml(transcriptXml);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toEqual({ start: 0.5, duration: 1.25, text: 'first line' });
    expect(segs[1].text).toBe("second's line");
  });
  it('decodes numeric entities', () => {
    expect(parseTimedXml('<transcript><text start="0" dur="1">a&#65;&#x42;</text></transcript>')[0].text).toBe('aAB');
  });
  it('empty / non-xml input → []', () => {
    expect(parseTimedXml('')).toEqual([]);
    expect(parseTimedXml('{"events":[]}')).toEqual([]);
  });
});

describe('extractJsonObject', () => {
  it('extracts balanced-brace JSON after marker', () => {
    const html = `<script>var ytInitialPlayerResponse = {"a":{"b":"x}y"},"z":1};</script>`;
    expect(extractJsonObject(html, 'ytInitialPlayerResponse')).toEqual({ a: { b: 'x}y' }, z: 1 });
  });
  it('returns null when marker missing', () => {
    expect(extractJsonObject('<html></html>', 'ytInitialPlayerResponse')).toBeNull();
  });
  it('does not end strings on escaped quotes', () => {
    const html = `<script>var ytInitialPlayerResponse = {"a":"x\\"}y","b":2};</script>`;
    expect(extractJsonObject(html, 'ytInitialPlayerResponse')).toEqual({ a: 'x"}y', b: 2 });
  });
  it('returns null for truncated JSON', () => {
    expect(extractJsonObject('<script>var ytInitialPlayerResponse = {"a":1', 'ytInitialPlayerResponse'))
      .toBeNull();
  });
  it('returns null for invalid JSON', () => {
    expect(extractJsonObject('<script>var ytInitialPlayerResponse = {a:1};</script>', 'ytInitialPlayerResponse'))
      .toBeNull();
  });
  it('retries later occurrence when first hit is only a reference', () => {
    const html = '<script>if(window.ytInitialPlayerResponse){doit()}</script>'
      + '<script>var ytInitialPlayerResponse = {"a":1};</script>';
    expect(extractJsonObject(html, 'ytInitialPlayerResponse')).toEqual({ a: 1 });
  });
  it('falls through an unclosed first object to a later occurrence', () => {
    const html = '<script>player = {"a":1</script><script>player = {"b":2};</script>';
    expect(extractJsonObject(html, 'player =')).toEqual({ b: 2 });
  });
});

describe('caption tracks', () => {
  const pr = { captions: { playerCaptionsTracklistRenderer: { captionTracks: [
    { baseUrl: 'https://t1', languageCode: 'en', kind: 'asr' },
    { baseUrl: 'https://t2', languageCode: 'en' },
    { baseUrl: 'https://t3', languageCode: 'zh' },
  ] } } };
  it('getCaptionTracks reads renderer list', () => {
    expect(getCaptionTracks(pr)).toHaveLength(3);
    expect(getCaptionTracks({})).toEqual([]);
    expect(getCaptionTracks({ captions: { playerCaptionsTracklistRenderer: { captionTracks: 'nope' } } }))
      .toEqual([]);
  });
  it('pickTrack prefers uploaded over asr', () => {
    expect(pickTrack(getCaptionTracks(pr), 'en')!.baseUrl).toBe('https://t2');
  });
  it('pickTrack prefers requested lang', () => {
    expect(pickTrack(getCaptionTracks(pr), 'zh')!.baseUrl).toBe('https://t3');
  });
  it('pickTrack falls back to first when lang missing', () => {
    expect(pickTrack(getCaptionTracks(pr), 'fr')!.baseUrl).toBe('https://t2');
  });
  it('pickTrack tolerates non-array input', () => {
    expect(pickTrack(undefined as any)).toBeNull();
    expect(pickTrack(null as any)).toBeNull();
  });
});

describe('fetchYouTubeTranscript', () => {
  const body = { events: [{ tStartMs: 0, dDurationMs: 500, segs: [{ utf8: 'hi' }] }] };
  const tracks: CaptionTrack[] = [
    { baseUrl: 'https://cap.test/asr', languageCode: 'en', kind: 'asr' },
    { baseUrl: 'https://cap.test/up?x=1', languageCode: 'en' },
  ];
  const fetcherResponding = (res: any) => (async () => res) as unknown as typeof fetch;
  const okJson = (b: any = body) => fetcherResponding({ ok: true, status: 200, json: async () => b });

  it('throws NO_CAPTIONS when track list is empty', async () => {
    await expectErr(fetchYouTubeTranscript('v', 't', [], undefined, okJson()), 'NO_CAPTIONS');
  });
  it('throws FETCH_FAILED with status on non-ok response', async () => {
    const f = fetcherResponding({ ok: false, status: 403 });
    await expectErr(fetchYouTubeTranscript('v', 't', tracks, undefined, f), 'FETCH_FAILED', '403');
  });
  it('throws NO_CAPTIONS when parsed segments are empty', async () => {
    await expectErr(
      fetchYouTubeTranscript('v', 't', tracks, undefined, okJson({ events: [] })), 'NO_CAPTIONS');
  });
  it('wraps res.json() failure as FETCH_FAILED', async () => {
    const f = fetcherResponding({ ok: true, status: 200, json: async () => { throw new Error('bad'); } });
    await expectErr(fetchYouTubeTranscript('v', 't', tracks, undefined, f), 'FETCH_FAILED', '字幕响应解析失败');
  });
  it('appends &fmt=json3 when baseUrl already has a query string', async () => {
    let url = '';
    const f = (async (u: any) => {
      url = String(u);
      return { ok: true, status: 200, json: async () => body };
    }) as unknown as typeof fetch;
    const r = await fetchYouTubeTranscript('v', 't', tracks, undefined, f); // 选中无 kind 的上传轨
    expect(url.endsWith('&fmt=json3')).toBe(true);
    expect(r.trackKind).toBe('uploaded');
    expect(r.segments).toEqual([{ start: 0, duration: 0.5, text: 'hi' }]);
    expect(r.language).toBe('en');
  });
  it('marks asr track as auto and joins with ?fmt=json3', async () => {
    let url = '';
    const f = (async (u: any) => {
      url = String(u);
      return { ok: true, status: 200, json: async () => body };
    }) as unknown as typeof fetch;
    const r = await fetchYouTubeTranscript('v', 't', [tracks[0]], undefined, f);
    expect(url.endsWith('?fmt=json3')).toBe(true);
    expect(r.trackKind).toBe('auto');
  });
  it('honours prefLang when picking a track', async () => {
    let url = '';
    const f = (async (u: any) => {
      url = String(u);
      return { ok: true, status: 200, json: async () => body };
    }) as unknown as typeof fetch;
    const withZh = [...tracks, { baseUrl: 'https://cap.test/zh', languageCode: 'zh' }];
    const r = await fetchYouTubeTranscript('v', 't', withZh, 'zh', f);
    expect(url).toBe('https://cap.test/zh?fmt=json3');
    expect(r.language).toBe('zh');
  });
});

describe('json3Url', () => {
  it('appends fmt=json3 to query-less url', () => {
    expect(json3Url('https://x/api/timedtext?v=1')).toBe('https://x/api/timedtext?v=1&fmt=json3');
  });
  it('overwrites existing fmt=srv3 instead of duplicating', () => {
    const u = json3Url('https://www.youtube.com/api/timedtext?v=1&fmt=srv3&lang=en');
    expect(u).toContain('fmt=json3');
    expect(u).not.toContain('srv3');
    expect((u.match(/fmt=/g) ?? [])).toHaveLength(1);
  });
  it('keeps other params intact', () => {
    const u = json3Url('https://x/t?v=abc&fmt=vtt&signature=SIG&exp=xpe');
    expect(u).toContain('v=abc');
    expect(u).toContain('signature=SIG');
    expect(u).toContain('exp=xpe');
    expect(u).toContain('fmt=json3');
  });
  it('invalid url falls back to string surgery', () => {
    const u = json3Url('not a url?fmt=vtt&x=1');
    expect(u).toContain('fmt=json3');
    expect(u).not.toContain('vtt');
  });
});

describe('getTranscriptParams', () => {
  const mkPr = (params: string | undefined) => ({
    engagementPanels: [
      { other: 1 },
      { engagementPanelSectionListRenderer: { content: { continuationItemRenderer: { continuationEndpoint: { getTranscriptEndpoint: { params } } } } } },
    ],
  });
  it('extracts params from engagement panel', () => {
    expect(getTranscriptParams(mkPr('TOKEN123'))).toBe('TOKEN123');
  });
  it('returns empty when missing', () => {
    expect(getTranscriptParams(mkPr(undefined))).toBe('');
    expect(getTranscriptParams({})).toBe('');
    expect(getTranscriptParams({ engagementPanels: 'nope' })).toBe('');
  });
});

describe('parseGetTranscript', () => {
  const cue = (startMs: string, durationMs: string, cueObj: any) =>
    ({ transcriptCueGroupRenderer: { cues: [{ transcriptCueRenderer: { startMs, durationMs, cue: cueObj } }] } });
  const gt = {
    actions: [{
      updateEngagementPanelAction: { content: { transcriptRenderer: { body: { transcriptBodyRenderer: {
        cueGroups: [
          cue('1000', '2000', { simpleText: 'hello world' }),
          cue('3500', '500', { runs: [{ text: 'next' }, { text: ' line' }] }),
          cue('5000', '0', { simpleText: '   ' }),
        ],
      } } } } },
    }],
  };
  it('parses cueGroups to segments', () => {
    const segs = parseGetTranscript(gt);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toEqual({ start: 1, duration: 2, text: 'hello world' });
    expect(segs[1]).toEqual({ start: 3.5, duration: 0.5, text: 'next line' });
  });
  it('degrades on malformed input', () => {
    expect(parseGetTranscript({})).toEqual([]);
    expect(parseGetTranscript(null)).toEqual([]);
    expect(parseGetTranscript({ actions: [{}] })).toEqual([]);
  });
});
