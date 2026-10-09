import { describe, it, expect } from 'vitest';
import { deleteHistoryEntry, listHistory, recordHistoryEntry, videoUrl } from '../lib/history';
import { fakeStorage } from './fakes';

const NOW = Date.now();
const seed = (data: Record<string, any>) => {
  const s = fakeStorage();
  return s.set(data).then(() => s);
};

describe('videoUrl', () => {
  it('youtube / bilibili 带分 P', () => {
    expect(videoUrl('youtube', 'abc')).toBe('https://www.youtube.com/watch?v=abc');
    expect(videoUrl('bilibili', 'BV1')).toBe('https://www.bilibili.com/video/BV1');
    expect(videoUrl('bilibili', 'BV1', 3)).toBe('https://www.bilibili.com/video/BV1?p=3');
    expect(videoUrl('bilibili', 'BV1', 1)).toBe('https://www.bilibili.com/video/BV1');
  });
});

describe('listHistory', () => {
  it('解析 sum:/mm: 键并按 _cachedAt 倒序', async () => {
    const s = await seed({
      'sum:youtube:v1:byok:gpt-4o:zh': { tldr: 'a', _title: '旧视频', _url: 'https://www.youtube.com/watch?v=v1', _cachedAt: NOW - 5000 },
      'sum:bilibili:BV1-c100:byok:gpt-4o:zh': { tldr: 'b', _title: '新视频', _url: 'https://www.bilibili.com/video/BV1', _cachedAt: NOW },
      'mm:youtube:v1:byok:gpt-4o:zh': { title: '导图根', _title: '导图视频', _cachedAt: NOW - 1000 },
      'settings': { providerMode: 'byok' },
      'telegraphToken': 'tok',
    });
    const list = await listHistory(s as any);
    expect(list).toHaveLength(3);
    expect(list[0].title).toBe('新视频');
    expect(list[0].kind).toBe('sum');
    expect(list[0].source).toBe('bilibili');
    expect(list[0].vid).toBe('BV1-c100');
    expect(list[1].kind).toBe('mm');
    expect(list[2].title).toBe('旧视频');
  });

  it('model 名含冒号也能解析（首尾锚定中间段）', async () => {
    const s = await seed({
      'sum:youtube:v1:byok:ollama:llama3:zh': { _cachedAt: NOW },
    });
    const list = await listHistory(s as any);
    expect(list[0].model).toBe('ollama:llama3');
    expect(list[0].lang).toBe('zh');
    expect(list[0].provider).toBe('byok');
  });

  it('lang 段带 ~salt 的键：盐被剥掉不误判为语言，条目正常入档', async () => {
    const s = await seed({
      'sum:youtube:v1:byok:gpt-4o:zh~en-p1a2b3c4': { _title: '带盐', _cachedAt: NOW },
      'mm:youtube:v1:byok:gpt-4o:zh~en': { _title: '导图带盐', _cachedAt: NOW },
    });
    const list = await listHistory(s as any);
    expect(list).toHaveLength(2);
    expect(list[0].lang).toBe('zh');
    expect(list[0].model).toBe('gpt-4o');
    expect(list[0].key).toContain('~'); // key 原样保留——删除/读取仍按完整键
  });

  it('旧版无元数据条目：title 退回 vid，url 为空', async () => {
    const s = await seed({
      'sum:youtube:v1:byok:m:zh': { tldr: 'x', _cachedAt: NOW },
    });
    const list = await listHistory(s as any);
    expect(list[0].title).toBe('v1');
    expect(list[0].url).toBe('');
  });

  it('畸形键与非缓存键被跳过', async () => {
    const s = await seed({
      'sum:youtube:v1': { _cachedAt: NOW },           // 段数不足
      'sumx:youtube:v1:byok:m:zh': { _cachedAt: NOW }, // 前缀不合法
      'other:key': {},
      'sum:youtube:ok:byok:m:zh': { _cachedAt: NOW },
    });
    const list = await listHistory(s as any);
    expect(list).toHaveLength(1);
    expect(list[0].vid).toBe('ok');
  });

  it('qa: 问答历史键不计入总结历史', async () => {
    const s = await seed({
      'qa:youtube:v1': { entries: [{ q: 'a', a: 'b', t: NOW }] },
      'sum:youtube:v1:byok:m:zh': { _cachedAt: NOW },
    });
    const list = await listHistory(s as any);
    expect(list).toHaveLength(1);
    expect(list[0].kind).toBe('sum');
  });
});

describe('deleteHistoryEntry', () => {
  it('删除指定键', async () => {
    const s = await seed({ 'sum:youtube:v1:byok:m:zh': { _cachedAt: NOW }, keep: 1 });
    await deleteHistoryEntry('sum:youtube:v1:byok:m:zh', s as any);
    expect(await listHistory(s as any)).toHaveLength(0);
    expect((await s.get('keep')).keep).toBe(1);
  });
});

const IDX = 'idx:history';
const idxEntry = (key: string, cachedAt: number, extra: any = {}) => ({
  key, kind: 'sum' as const, title: 'T', source: 'youtube', vid: 'v1',
  url: 'https://www.youtube.com/watch?v=v1', provider: 'byok', model: 'm',
  lang: 'zh', cachedAt, ...extra,
});

describe('idx:history 索引', () => {
  it('索引存在时按索引渲染——不全表扫描（未入索引的键不出现）', async () => {
    const s = await seed({
      [IDX]: { entries: [idxEntry('sum:youtube:v1:byok:m:zh', NOW)] },
      // 未入索引的"幽灵"键——走全表才会被看见；走索引就看不到
      'sum:youtube:ghost:byok:m:zh': { _cachedAt: NOW },
    });
    const list = await listHistory(s as any);
    expect(list).toHaveLength(1);
    expect(list[0].vid).toBe('v1');
  });

  it('索引缺失时全表扫描 + 顺手重建索引供下次走捷径', async () => {
    const s = await seed({ 'sum:youtube:v1:byok:m:zh': { _title: '视频T', _url: 'u', _cachedAt: NOW } });
    const list = await listHistory(s as any);
    expect(list).toHaveLength(1);
    const idx = (await s.get(IDX))[IDX];
    expect(idx.entries[0].key).toBe('sum:youtube:v1:byok:m:zh');
    expect(idx.entries[0].title).toBe('视频T');
  });

  it('索引内过期条目按 TTL 过滤（evict 删键但索引漂移时自行过期）', async () => {
    const s = await seed({
      [IDX]: { entries: [
        idxEntry('sum:youtube:old:byok:m:zh', NOW - 40 * 24 * 3600_000, { vid: 'old' }),
        idxEntry('sum:youtube:new:byok:m:zh', NOW, { vid: 'new' }),
      ] },
    });
    const list = await listHistory(s as any);
    expect(list).toHaveLength(1);
    expect(list[0].vid).toBe('new');
  });

  it('recordHistoryEntry 登记 + deleteHistoryEntry 摘除', async () => {
    const s = fakeStorage();
    await recordHistoryEntry(idxEntry('sum:youtube:v1:byok:m:zh', NOW), s as any);
    expect(await listHistory(s as any)).toHaveLength(1);
    await deleteHistoryEntry('sum:youtube:v1:byok:m:zh', s as any);
    expect((await s.get(IDX))[IDX].entries).toHaveLength(0);
  });

  it('同键重写覆盖索引条目而非重复', async () => {
    const s = fakeStorage();
    await recordHistoryEntry(idxEntry('sum:youtube:v1:byok:m:zh', NOW - 100, { title: '旧标题' }), s as any);
    await recordHistoryEntry(idxEntry('sum:youtube:v1:byok:m:zh', NOW, { title: '新标题' }), s as any);
    const list = await listHistory(s as any);
    expect(list).toHaveLength(1);
    expect(list[0].title).toBe('新标题');
  });
});
