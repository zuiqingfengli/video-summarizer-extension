import { describe, it, expect } from 'vitest';
import { parseJson3, extractJsonObject, getCaptionTracks, pickTrack } from '../lib/extractors/youtube';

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
});

describe('extractJsonObject', () => {
  it('extracts balanced-brace JSON after marker', () => {
    const html = `<script>var ytInitialPlayerResponse = {"a":{"b":"x}y"},"z":1};</script>`;
    expect(extractJsonObject(html, 'ytInitialPlayerResponse')).toEqual({ a: { b: 'x}y' }, z: 1 });
  });
  it('returns null when marker missing', () => {
    expect(extractJsonObject('<html></html>', 'ytInitialPlayerResponse')).toBeNull();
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
});
