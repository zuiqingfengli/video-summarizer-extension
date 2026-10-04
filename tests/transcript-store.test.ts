import { describe, it, expect, beforeEach } from 'vitest';
import {
  transcriptKey, videoStoreId, putTranscript, getTranscript, _clearTranscriptStore,
} from '../lib/transcript-store';
import type { TranscriptResult } from '../lib/types';

const tr = (id: string): TranscriptResult => ({
  videoId: id, title: id, trackKind: 'auto',
  segments: [{ start: 0, duration: 2, text: `seg-${id}` }],
});

beforeEach(() => _clearTranscriptStore());

describe('transcriptKey / videoStoreId', () => {
  it('prefixes source and appends cid only for bilibili', () => {
    expect(transcriptKey('youtube', 'v1')).toBe('youtube:v1');
    // B站 cid 缺失时退化 -p{n}：多 P 视频在脏状态下也不互串缓存
    expect(transcriptKey('bilibili', 'BV1')).toBe('bilibili:BV1-p1');
    expect(transcriptKey('bilibili', 'BV1', undefined, 3)).toBe('bilibili:BV1-p3');
    expect(transcriptKey('bilibili', 'BV1', 100)).toBe('bilibili:BV1-c100');
    // 与总结缓存键的 vid 推导一致：非 bilibili 来源忽略 cid/p
    expect(transcriptKey('youtube', 'v1', 100, 2)).toBe('youtube:v1');
    expect(videoStoreId('bilibili', 'BV1', 200)).toBe('BV1-c200');
    expect(videoStoreId('bilibili', 'BV1', 200, 5)).toBe('BV1-c200');
  });
});

describe('transcript store', () => {
  it('puts and gets transcripts', () => {
    putTranscript('youtube:v1', tr('v1'));
    expect(getTranscript('youtube:v1')?.videoId).toBe('v1');
    expect(getTranscript('youtube:v2')).toBeUndefined();
  });
  it('distinguishes bilibili cid keys', () => {
    putTranscript(transcriptKey('bilibili', 'BV1', 100), tr('p100'));
    putTranscript(transcriptKey('bilibili', 'BV1', 200), tr('p200'));
    expect(getTranscript(transcriptKey('bilibili', 'BV1', 100))?.videoId).toBe('p100');
    expect(getTranscript(transcriptKey('bilibili', 'BV1', 200))?.videoId).toBe('p200');
    expect(getTranscript(transcriptKey('bilibili', 'BV1'))).toBeUndefined();
  });
  it('evicts oldest entry beyond cap of 8', () => {
    for (let i = 0; i < 9; i++) putTranscript(`youtube:v${i}`, tr(`v${i}`));
    expect(getTranscript('youtube:v0')).toBeUndefined(); // 最旧被淘汰
    expect(getTranscript('youtube:v8')?.videoId).toBe('v8');
    expect(getTranscript('youtube:v1')?.videoId).toBe('v1');
  });
  it('get refreshes LRU recency', () => {
    for (let i = 0; i < 8; i++) putTranscript(`youtube:v${i}`, tr(`v${i}`));
    getTranscript('youtube:v0'); // 触碰最旧项使其变新
    putTranscript('youtube:v8', tr('v8'));
    expect(getTranscript('youtube:v0')?.videoId).toBe('v0'); // 仍在
    expect(getTranscript('youtube:v1')).toBeUndefined();     // v1 成为最旧被淘汰
  });
  it('re-putting existing key refreshes recency without duplicating', () => {
    for (let i = 0; i < 8; i++) putTranscript(`youtube:v${i}`, tr(`v${i}`));
    putTranscript('youtube:v0', tr('v0-new')); // 覆盖并移到最新
    putTranscript('youtube:v8', tr('v8'));
    expect(getTranscript('youtube:v0')?.videoId).toBe('v0-new');
    expect(getTranscript('youtube:v1')).toBeUndefined();
  });
});
