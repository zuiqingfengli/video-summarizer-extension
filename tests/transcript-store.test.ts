import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  transcriptKey, videoStoreId, putTranscript, getTranscript, loadTranscript,
  _clearTranscriptStore,
} from '../lib/transcript-store';
import type { KVStore, TranscriptResult } from '../lib/types';

const tr = (id: string): TranscriptResult => ({
  videoId: id, title: id, trackKind: 'auto',
  segments: [{ start: 0, duration: 2, text: `seg-${id}` }],
});

// 最小 KVStore 实现——loadTranscript 的持久层读写只依赖 get/set/remove
const fakeStorage = (): KVStore & { data: Record<string, any> } => {
  const data: Record<string, any> = {};
  return {
    data,
    get: vi.fn(async (k: any) =>
      k === null ? { ...data } : Object.fromEntries([k].flat().filter(x => x in data).map(x => [x, data[x]]))),
    set: vi.fn(async (items: Record<string, any>) => { Object.assign(data, items); }),
    remove: vi.fn(async (k: any) => { for (const x of [k].flat()) delete data[x]; }),
  };
};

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

describe('持久层（storage.local 写穿）', () => {
  it('put 写穿 storage；内存清空后 loadTranscript 从持久层命中并回填', async () => {
    const storage = fakeStorage();
    putTranscript('youtube:v1', tr('v1'), storage);
    await vi.waitFor(() => expect(storage.data['tr:youtube:v1']).toBeTruthy());
    _clearTranscriptStore(); // 模拟 SW 被杀——内存丢失
    const t = await loadTranscript('youtube:v1', storage);
    expect(t?.videoId).toBe('v1');
    expect(t?.segments[0]?.text).toBe('seg-v1');
    expect(getTranscript('youtube:v1')?.videoId).toBe('v1'); // 已回填内存
  });

  it('partial（残缺转写）不落盘——内存可复用，SW 死后不复活', async () => {
    const storage = fakeStorage();
    putTranscript('youtube:v1', { ...tr('v1'), partial: true }, storage);
    await new Promise(r => setTimeout(r, 10));
    expect(storage.data['tr:youtube:v1']).toBeUndefined();
    expect(getTranscript('youtube:v1')?.videoId).toBe('v1'); // 内存层照常命中
    _clearTranscriptStore(); // 模拟 SW 被杀
    expect(await loadTranscript('youtube:v1', storage)).toBeUndefined(); // 持久层无尸可还
  });

  it('持久层过期条目按 miss 处理并清理', async () => {
    const storage = fakeStorage();
    storage.data['tr:youtube:v1'] = { ...tr('v1'), _cachedAt: Date.now() - 31 * 24 * 3600_000 };
    expect(await loadTranscript('youtube:v1', storage)).toBeUndefined();
    await vi.waitFor(() => expect(storage.data['tr:youtube:v1']).toBeUndefined());
  });
});
