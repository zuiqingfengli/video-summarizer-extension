import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  md5, mixinKey, signWbiParams, getWbiMixinKey, fetchWbiPlayerData,
} from '../lib/extractors/bilibili-wbi';

const refMd5 = (s: string) => createHash('md5').update(s, 'utf8').digest('hex');

describe('md5', () => {
  it('标准向量', () => {
    expect(md5('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5('The quick brown fox jumps over the lazy dog'))
      .toBe('9e107d9d372bb6826bd81d3542a419d6');
  });

  it('与 node:crypto 一致（UTF-8 / 填充边界 / 长输入）', () => {
    const cases = [
      '中文查询参数',
      'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(63), 'a'.repeat(64), 'a'.repeat(65),
      'x'.repeat(1000),
      'bvid=BV1xx411c7mD&cid=123456&wts=1702204169',
    ];
    for (const s of cases) expect(md5(s)).toBe(refMd5(s));
  });
});

describe('mixinKey', () => {
  it('官方文档向量', () => {
    // bilibili-API-collect wbi.md 示例
    expect(mixinKey('7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45'))
      .toBe('ea1db124af3c7062474693fa704f4ff8');
  });
});

describe('signWbiParams', () => {
  const MIXIN = 'ea1db124af3c7062474693fa704f4ff8';

  it('官方文档完整签名向量', () => {
    // wbi.md: bar=514&foo=114&wts=1702204169&zab=1919810 + mixin → 8f6f...
    const { query, wRid } = signWbiParams(
      { foo: '114', bar: '514', zab: 1919810, wts: 1702204169 }, MIXIN,
    );
    expect(query).toBe('bar=514&foo=114&wts=1702204169&zab=1919810');
    expect(wRid).toBe('8f6f2b5b3d485fe1886cec6a0be8c5d4');
  });

  it('按 key 字典序排序且输出确定', () => {
    const a = signWbiParams({ wts: 1, cid: 2, bvid: 'BV1' }, MIXIN);
    const b = signWbiParams({ bvid: 'BV1', cid: 2, wts: 1 }, MIXIN);
    expect(a.query).toBe('bvid=BV1&cid=2&wts=1');
    expect(a).toEqual(b);
    expect(a.wRid).toBe(refMd5('bvid=BV1&cid=2&wts=1' + MIXIN));
  });

  it("!'()* 按 B 站要求百分号编码且大写", () => {
    const { query } = signWbiParams({ v: "x!'()* y" }, 'm');
    expect(query).toBe('v=x%21%27%28%29%2A%20y');
  });
});

describe('getWbiMixinKey', () => {
  const nav = {
    code: 0,
    data: {
      wbi_img: {
        img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
        sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
      },
    },
  };

  it('nav → mixin key，且同一 fetcher 缓存', async () => {
    const fetcher = vi.fn(async (_url: string, _init?: any) => ({ ok: true, json: async () => nav }));
    const key = await getWbiMixinKey(fetcher as any);
    expect(key).toBe('ea1db124af3c7062474693fa704f4ff8');
    expect(await getWbiMixinKey(fetcher as any)).toBe(key);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe('https://api.bilibili.com/x/web-interface/nav');
    expect(fetcher.mock.calls[0][1]).toEqual({ credentials: 'include' });
  });

  it('nav 非 ok / 缺 wbi_img / 抛错 → null', async () => {
    expect(await getWbiMixinKey(vi.fn(async () => ({ ok: false, status: 500 })) as any)).toBeNull();
    const noImg = vi.fn(async () => ({ ok: true, json: async () => ({ code: 0, data: {} }) }));
    expect(await getWbiMixinKey(noImg as any)).toBeNull();
    const boom = vi.fn(async () => { throw new Error('network'); });
    expect(await getWbiMixinKey(boom as any)).toBeNull();
  });
});

describe('fetchWbiPlayerData', () => {
  const nav = {
    code: 0,
    data: {
      wbi_img: {
        img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
        sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
      },
    },
  };
  const MIXIN = 'ea1db124af3c7062474693fa704f4ff8';

  it('nav + 签名请求 → 返回 data', async () => {
    const player = { code: 0, data: { title: 'T', subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//a/b.json' }] } } };
    const fetcher = vi.fn(async (url: string, _init?: any) => {
      if (url.includes('/x/web-interface/nav')) return { ok: true, json: async () => nav };
      if (url.includes('/x/player/wbi/v2')) return { ok: true, json: async () => player };
      throw new Error(`unexpected url: ${url}`);
    });
    const data = await fetchWbiPlayerData('BV1abc', 42, fetcher as any);
    expect(data.title).toBe('T');
    expect(fetcher).toHaveBeenCalledTimes(2);
    const wbiUrl = String(fetcher.mock.calls[1][0]);
    const m = wbiUrl.match(/^https:\/\/api\.bilibili\.com\/x\/player\/wbi\/v2\?(.*)&w_rid=([0-9a-f]{32})$/);
    expect(m).not.toBeNull();
    const signedQuery = m![1];
    expect(signedQuery).toMatch(/^bvid=BV1abc&cid=42&wts=\d+$/);
    expect(m![2]).toBe(refMd5(signedQuery + MIXIN));
    expect(fetcher.mock.calls[1][1]).toEqual({ credentials: 'include' });
  });

  it('nav 失败 → null（不再发 wbi 请求）', async () => {
    const fetcher = vi.fn(async () => ({ ok: false, status: 500 }));
    expect(await fetchWbiPlayerData('BV1', 1, fetcher as any)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('wbi/v2 非 ok → null', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('nav')) return { ok: true, json: async () => nav };
      return { ok: false, status: 412 };
    });
    expect(await fetchWbiPlayerData('BV1', 1, fetcher as any)).toBeNull();
  });

  it('wbi/v2 code !== 0 → null', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('nav')) return { ok: true, json: async () => nav };
      return { ok: true, json: async () => ({ code: -403 }) };
    });
    expect(await fetchWbiPlayerData('BV1', 1, fetcher as any)).toBeNull();
  });
});
