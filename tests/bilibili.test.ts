import { describe, it, expect, vi } from 'vitest';
import {
  extractBvid, parseBilibiliSubtitle, normalizeSubUrl, fetchBilibiliTranscript,
  resolveBilibiliCid, resolveBilibiliPage,
} from '../lib/extractors/bilibili';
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

it('extractBvid from url', () => {
  expect(extractBvid('https://www.bilibili.com/video/BV1xx411c7mD?p=2')).toBe('BV1xx411c7mD');
  expect(extractBvid('https://example.com')).toBeNull();
});

it('parseBilibiliSubtitle maps body', () => {
  const segs = parseBilibiliSubtitle({ body: [{ from: 1.5, to: 3, content: '第一句' }, { from: 3, to: 5, content: '' }] });
  expect(segs).toEqual([{ start: 1.5, duration: 1.5, text: '第一句' }]);
});

it('parseBilibiliSubtitle clamps negative duration to 0', () => {
  const segs = parseBilibiliSubtitle({ body: [{ from: 5, to: 3, content: 'x' }, { from: 1, content: 'y' }] });
  expect(segs).toEqual([
    { start: 5, duration: 0, text: 'x' },
    { start: 1, duration: 0, text: 'y' },
  ]);
});

it('parseBilibiliSubtitle degrades on non-array body', () => {
  expect(parseBilibiliSubtitle({ body: 'nope' })).toEqual([]);
  expect(parseBilibiliSubtitle(null)).toEqual([]);
  expect(parseBilibiliSubtitle({})).toEqual([]);
});

it('normalizeSubUrl handles protocol-relative', () => {
  expect(normalizeSubUrl('//aisubtitle.hdslb.com/x.json')).toBe('https://aisubtitle.hdslb.com/x.json');
  expect(normalizeSubUrl('http://a/b.json')).toBe('http://a/b.json');
});

describe('fetchBilibiliTranscript', () => {
  it('no subtitles → NO_CAPTIONS', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) }));
    await expect(fetchBilibiliTranscript('BV1', 123, fetcher as any))
      .rejects.toMatchObject({ code: 'NO_CAPTIONS' });
  });

  it('subtitle track without subtitle_url → NO_CAPTIONS', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [{}] } } }) }));
    await expectErr(fetchBilibiliTranscript('BV1', 1, fetcher as any), 'NO_CAPTIONS');
  });

  it('happy path', async () => {
    const player = { code: 0, data: { title: 'T', subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: '//a/b.json' }] } } };
    const sub = { body: [{ from: 0, to: 2, content: 'hi' }] };
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => player })
      .mockResolvedValueOnce({ ok: true, json: async () => sub });
    const t = await fetchBilibiliTranscript('BV1', 42, fetcher as any);
    expect(t.videoId).toBe('BV1');
    expect(t.title).toBe('T');
    expect(t.trackKind).toBe('uploaded');
    expect(t.language).toBe('zh-CN');
    expect(t.segments[0].text).toBe('hi');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][0]).toBe('https://api.bilibili.com/x/player/v2?bvid=BV1&cid=42');
    expect(fetcher.mock.calls[0][1]).toEqual({ credentials: 'include' });
    expect(fetcher.mock.calls[1][0]).toBe('https://a/b.json');
    expect(fetcher.mock.calls[1][1]).toEqual({ credentials: 'include' });
  });

  it('pickedLan 显式选轨：多轨列表不取 [0]，选中指定轨', async () => {
    // 轨列表 [错轨ai-zh, 正轨zh-CN]——抽签取[0]正是"内容对不上"的来源
    const player = { code: 0, data: { title: 'T', subtitle: { subtitles: [
      { lan: 'ai-zh', subtitle_url: '//a/wrong.json' },
      { lan: 'zh-CN', subtitle_url: '//a/right.json' },
    ] } } };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/x/player/v2')) return { ok: true, json: async () => player };
      if (url === 'https://a/right.json') return { ok: true, json: async () => ({ body: [{ from: 0, to: 1, content: '正轨' }] }) };
      if (url === 'https://a/wrong.json') return { ok: true, json: async () => ({ body: [{ from: 0, to: 1, content: '错轨' }] }) };
      throw new Error(`unexpected url: ${url}`);
    });
    const t = await fetchBilibiliTranscript('BV1', 1, fetcher as any, 1, 'zh-CN');
    expect(t.language).toBe('zh-CN');
    expect(t.segments[0].text).toBe('正轨');
    // 未指定轨 → 维持 [0] 默认（B站默认轨语义）
    const t2 = await fetchBilibiliTranscript('BV1', 1, fetcher as any);
    expect(t2.language).toBe('ai-zh');
    // 选轨失效（轨被下架）→ 回退 [0] 而不是取不到字幕
    const t3 = await fetchBilibiliTranscript('BV1', 1, fetcher as any, 1, 'en');
    expect(t3.language).toBe('ai-zh');
  });

  it('错轨自救：[0] 内容与标题零命中 → 自动换下一轨', async () => {
    // 实测场景：B站把别的视频的字幕轨挂进列表（西游记轨挂在狂犬病视频下），
    // subs[0] 抽签命中错轨 → 标题锚点校验判可疑 → 换 zh-CN 正轨
    const player = { code: 0, data: { subtitle: { subtitles: [
      { lan: 'ai-zh', subtitle_url: '//a/xiyou.json' },
      { lan: 'zh-CN', subtitle_url: '//a/kuangquan.json' },
    ] } } };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/x/player/v2')) return { ok: true, json: async () => player };
      if (url === 'https://a/xiyou.json') {
        return { ok: true, json: async () => ({ body: [{ from: 0, to: 1, content: '你就是唐僧，大王回宫了' }] }) };
      }
      if (url === 'https://a/kuangquan.json') {
        return { ok: true, json: async () => ({ body: [{ from: 0, to: 1, content: '狂犬病病毒侵入神经细胞' }] }) };
      }
      throw new Error(`unexpected url: ${url}`);
    });
    const t = await fetchBilibiliTranscript('BV1', 1, fetcher as any, 1, undefined, '为什么说狂犬病一旦发病');
    expect(t.language).toBe('zh-CN');
    expect(t.segments[0].text).toContain('狂犬病');
    expect(t.suspicious).toBeFalsy();
  });

  it('全部轨可疑 → 仍返回首条可用轨并打 suspicious 标记（不阻断）', async () => {
    const player = { code: 0, data: { subtitle: { subtitles: [
      { lan: 'ai-zh', subtitle_url: '//a/wrong.json' },
    ] } } };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/x/player/v2')) return { ok: true, json: async () => player };
      if (url === 'https://a/wrong.json') {
        return { ok: true, json: async () => ({ body: [{ from: 0, to: 1, content: '你就是唐僧，大王回宫了' }] }) };
      }
      // wbi/nav/view/conclusion 等兜底探测——让 mock 一律返空
      return { ok: true, json: async () => ({ code: -1, data: {} }) };
    });
    const t = await fetchBilibiliTranscript('BV1', 1, fetcher as any, 1, undefined, '为什么说狂犬病一旦发病');
    expect(t.language).toBe('ai-zh');
    expect(t.suspicious).toBe(true);
  });

  it('ai- lan track → trackKind auto', async () => {
    const player = { code: 0, data: { title: 'T', subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//a/b.json' }] } } };
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => player })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ body: [{ from: 0, to: 1, content: 'x' }] }) });
    const t = await fetchBilibiliTranscript('BV1', 1, fetcher as any);
    expect(t.trackKind).toBe('auto');
    expect(t.language).toBe('ai-zh');
  });

  it('v2 无字幕 → WBI 兜底拿到 ai-zh 轨 → trackKind auto', async () => {
    const v2 = { code: 0, data: { title: 'T', subtitle: { subtitles: [] } } };
    const nav = {
      code: 0,
      data: {
        wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        },
      },
    };
    const wbi = { code: 0, data: { title: 'WT', subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//a/ai.json' }] } } };
    const sub = { body: [{ from: 0, to: 1, content: 'ai字幕' }] };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/x/player/v2')) return { ok: true, json: async () => v2 };
      if (url.includes('/x/web-interface/nav')) return { ok: true, json: async () => nav };
      if (url.includes('/x/player/wbi/v2')) return { ok: true, json: async () => wbi };
      if (url === 'https://a/ai.json') return { ok: true, json: async () => sub };
      throw new Error(`unexpected url: ${url}`);
    });
    const t = await fetchBilibiliTranscript('BV1', 7, fetcher as any);
    expect(t.trackKind).toBe('auto');
    expect(t.language).toBe('ai-zh');
    expect(t.title).toBe('WT');
    expect(t.segments[0].text).toBe('ai字幕');
    // v2 + nav + wbi/v2 + 字幕 = 4 次请求
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(String(fetcher.mock.calls[2][0])).toContain('/x/player/wbi/v2?bvid=BV1&cid=7&wts=');
    expect(String(fetcher.mock.calls[2][0])).toMatch(/&w_rid=[0-9a-f]{32}$/);
  });

  it('v2 无字幕且 WBI 也失败 → NO_CAPTIONS', async () => {
    const v2 = { code: 0, data: { subtitle: { subtitles: [] } } };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/x/player/v2')) return { ok: true, json: async () => v2 };
      return { ok: false, status: 500 }; // nav / wbi / view / conclusion 都失败
    });
    await expectErr(fetchBilibiliTranscript('BV1', 1, fetcher as any), 'NO_CAPTIONS');
  });

  it('v2+wbi 都无字幕 → conclusion 官方AI字幕命中 → 当字幕用', async () => {
    const v2 = { code: 0, data: { title: 'T', subtitle: { subtitles: [] } } };
    const nav = {
      code: 0,
      data: {
        wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        },
      },
    };
    const view = { code: 0, data: { owner: { mid: 297242063 }, pages: [{ cid: 7 }] } };
    const concl = {
      code: 0,
      data: {
        model_result: {
          result_type: 2, summary: '官方摘要',
          subtitle: [{ part_subtitle: [
            { content: '第一句', start_timestamp: 0, end_timestamp: 5 },
            { content: '第二句', start_timestamp: 5.5, end_timestamp: 12 },
          ] }],
        },
      },
    };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/x/player/v2')) return { ok: true, json: async () => v2 };
      if (url.includes('/web-interface/nav')) return { ok: true, json: async () => nav };
      if (url.includes('/x/player/wbi/v2')) return { ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) };
      if (url.includes('/web-interface/view?')) return { ok: true, json: async () => view };
      if (url.includes('conclusion/get')) return { ok: true, json: async () => concl };
      throw new Error(`unexpected url: ${url}`);
    });
    const t = await fetchBilibiliTranscript('BV1', 7, fetcher as any);
    expect(t.segments).toHaveLength(2);
    expect(t.segments[0]).toMatchObject({ start: 0, duration: 5, text: '第一句' });
    expect(t.segments[1]).toMatchObject({ start: 5.5, duration: 6.5, text: '第二句' });
    expect(t.trackKind).toBe('auto');
    expect(t.resolvedCid).toBe(7);
    // conclusion 请求带 WBI 签名与 up_mid
    const conclUrl = String(fetcher.mock.calls.find(c => String(c[0]).includes('conclusion'))![0]);
    expect(conclUrl).toContain('up_mid=297242063');
    expect(conclUrl).toMatch(/w_rid=[0-9a-f]{32}/);
  });

  it('conclusion 多P字幕数组按当前分P选择，不固定取[0]', async () => {
    const v2 = { code: 0, data: { title: '整稿', subtitle: { subtitles: [] } } };
    const nav = {
      code: 0,
      data: {
        wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        },
      },
    };
    const view = { code: 0, data: { owner: { mid: 1 }, pages: [{ cid: 7, part: '上' }, { cid: 8, part: '下' }] } };
    const concl = {
      code: 0,
      data: {
        model_result: {
          result_type: 2, summary: 'S',
          subtitle: [
            { cid: 7, part: '上', part_subtitle: [{ content: 'P1的话', start_timestamp: 0, end_timestamp: 5 }] },
            { cid: 8, part: '下', part_subtitle: [{ content: 'P2的话', start_timestamp: 0, end_timestamp: 9 }] },
          ],
        },
      },
    };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/x/player/v2')) return { ok: true, json: async () => v2 };
      if (url.includes('/web-interface/nav')) return { ok: true, json: async () => nav };
      if (url.includes('/x/player/wbi/v2')) return { ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) };
      if (url.includes('/web-interface/view?')) return { ok: true, json: async () => view };
      if (url.includes('conclusion/get')) return { ok: true, json: async () => concl };
      throw new Error(`unexpected url: ${url}`);
    });
    // P2（cid=8）：必须命中第 2 条字幕而非固定 [0]
    const t2 = await fetchBilibiliTranscript('BV1', 8, fetcher as any, 2);
    expect(t2.segments).toHaveLength(1);
    expect(t2.segments[0].text).toBe('P2的话');
    expect(t2.via).toBe('concl');
    // 分P序数越界/无法定位 → 落到 [p-1] 兜底或 NO_CAPTIONS，绝不静默用 P1
    const t1 = await fetchBilibiliTranscript('BV1', 7, fetcher as any, 1);
    expect(t1.segments[0].text).toBe('P1的话');
  });

  it('单P视频的 conclusion 多条目数组不许取[0]——宁落 NO_CAPTIONS 走 ASR', async () => {
    const nav = {
      code: 0,
      data: {
        wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        },
      },
    };
    // 单P视频（pages=1），concl.subtitle 却有 2 条 = 合辑分集列表而非分P数组
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/x/player/v2')) return { ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) };
      if (url.includes('/web-interface/nav')) return { ok: true, json: async () => nav };
      if (url.includes('/x/player/wbi/v2')) return { ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) };
      if (url.includes('/web-interface/view?')) return { ok: true, json: async () => ({ code: 0, data: { owner: { mid: 1 }, pages: [{ cid: 7 }] } }) };
      if (url.includes('conclusion/get')) return {
        ok: true, json: async () => ({
          code: 0, data: { model_result: { result_type: 2, subtitle: [
            { part_subtitle: [{ content: '第一集', start_timestamp: 0, end_timestamp: 5 }] },
            { part_subtitle: [{ content: '第二集', start_timestamp: 0, end_timestamp: 5 }] },
          ] } },
        }),
      };
      throw new Error(`unexpected url: ${url}`);
    });
    await expectErr(fetchBilibiliTranscript('BV1', 7, fetcher as any, 1), 'NO_CAPTIONS');
  });

  it('conclusion 无 AI 字幕字段 → 仍抛 NO_CAPTIONS 走 ASR', async () => {
    const nav = {
      code: 0,
      data: {
        wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
        },
      },
    };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/x/player/v2')) return { ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) };
      if (url.includes('/web-interface/nav')) return { ok: true, json: async () => nav };
      if (url.includes('/x/player/wbi/v2')) return { ok: true, json: async () => ({ code: 0, data: { subtitle: { subtitles: [] } } }) };
      if (url.includes('/web-interface/view?')) return { ok: true, json: async () => ({ code: 0, data: { owner: { mid: 1 }, pages: [{ cid: 7 }] } }) };
      // 有官方摘要但无 subtitle 字段——不能当字幕，照旧抛 NO_CAPTIONS
      if (url.includes('conclusion/get')) return { ok: true, json: async () => ({ code: 0, data: { model_result: { result_type: 1, summary: 'S' } } }) };
      throw new Error(`unexpected url: ${url}`);
    });
    await expectErr(fetchBilibiliTranscript('BV1', 7, fetcher as any), 'NO_CAPTIONS');
  });

  it('code -101 → NEED_LOGIN', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ code: -101 }) }));
    await expectErr(fetchBilibiliTranscript('BV1', 1, fetcher as any), 'NEED_LOGIN');
  });

  it('other non-zero api code → FETCH_FAILED with code in message', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ code: -404 }) }));
    await expectErr(fetchBilibiliTranscript('BV1', 1, fetcher as any), 'FETCH_FAILED', 'code=-404');
  });

  it('player/v2 non-ok → FETCH_FAILED with status', async () => {
    const fetcher = vi.fn(async () => ({ ok: false, status: 412 }));
    await expectErr(fetchBilibiliTranscript('BV1', 1, fetcher as any), 'FETCH_FAILED', '412');
  });

  it('player/v2 json parse failure → FETCH_FAILED', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => { throw new Error('bad'); } }));
    await expectErr(fetchBilibiliTranscript('BV1', 1, fetcher as any), 'FETCH_FAILED');
  });

  it('subtitle request non-ok → FETCH_FAILED', async () => {
    const player = { code: 0, data: { subtitle: { subtitles: [{ lan: 'zh', subtitle_url: '//a/b.json' }] } } };
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => player })
      .mockResolvedValueOnce({ ok: false, status: 403 });
    await expectErr(fetchBilibiliTranscript('BV1', 1, fetcher as any), 'FETCH_FAILED', '403');
  });

  it('empty parsed segments → NO_CAPTIONS', async () => {
    const player = { code: 0, data: { subtitle: { subtitles: [{ lan: 'zh', subtitle_url: '//a/b.json' }] } } };
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => player })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ body: [] }) });
    await expectErr(fetchBilibiliTranscript('BV1', 1, fetcher as any), 'NO_CAPTIONS');
  });

  it('响应 bvid 与请求不符（串P/脏cid）→ 按 view API 重解析 cid 重试', async () => {
    const wrong = { code: 0, data: { bvid: 'BV-OTHER', title: '别的视频', subtitle: { subtitles: [{ lan: 'zh', subtitle_url: '//a/w.json' }] } } };
    const right = { code: 0, data: { bvid: 'BV1', title: 'T', subtitle: { subtitles: [{ lan: 'zh', subtitle_url: '//a/b.json' }] } } };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('cid=999')) return { ok: true, json: async () => wrong };
      if (url.includes('/web-interface/view')) {
        return { ok: true, json: async () => ({ code: 0, data: { pages: [{ cid: 42 }] } }) };
      }
      if (url.includes('cid=42')) return { ok: true, json: async () => right };
      if (url === 'https://a/b.json') return { ok: true, json: async () => ({ body: [{ from: 0, to: 1, content: 'hi' }] }) };
      throw new Error(`unexpected url: ${url}`);
    });
    const t = await fetchBilibiliTranscript('BV1', 999, fetcher as any, 1);
    expect(t.title).toBe('T');
    expect(t.segments[0].text).toBe('hi');
  });

  it('重试后 bvid 仍不符 → FETCH_FAILED 分P数据异常', async () => {
    const wrong = { code: 0, data: { bvid: 'BV-OTHER', title: 'W', subtitle: { subtitles: [] } } };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/web-interface/view')) {
        return { ok: true, json: async () => ({ code: 0, data: { pages: [{ cid: 42 }] } }) };
      }
      return { ok: true, json: async () => wrong };
    });
    await expectErr(fetchBilibiliTranscript('BV1', 999, fetcher as any), 'FETCH_FAILED', '分P数据异常');
  });

  it('同 bvid 但 cid 回显不符（错分P数据）→ 按 view API 重解析重试', async () => {
    // 多P视频所有分P共享同一 bvid——只验 bvid 拦不住错分P数据，必须验 cid 回显：
    // 请求 cid=999 但响应数据归属 cid=888（无效 cid 被服务端解析到别的分P）
    const wrongPart = { code: 0, data: { bvid: 'BV1', cid: 888, title: '别的分P', subtitle: { subtitles: [{ lan: 'zh', subtitle_url: '//a/w.json' }] } } };
    const right = { code: 0, data: { bvid: 'BV1', cid: 42, title: 'T', subtitle: { subtitles: [{ lan: 'zh', subtitle_url: '//a/b.json' }] } } };
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('cid=999')) return { ok: true, json: async () => wrongPart };
      if (url.includes('/web-interface/view')) {
        return { ok: true, json: async () => ({ code: 0, data: { pages: [{ cid: 42 }] } }) };
      }
      if (url.includes('cid=42')) return { ok: true, json: async () => right };
      if (url === 'https://a/b.json') return { ok: true, json: async () => ({ body: [{ from: 0, to: 1, content: 'hi' }] }) };
      throw new Error(`unexpected url: ${url}`);
    });
    const t = await fetchBilibiliTranscript('BV1', 999, fetcher as any, 1);
    expect(t.title).toBe('T');
    expect(t.resolvedCid).toBe(42);
  });
});

describe('resolveBilibiliCid', () => {
  const viewResp = (pages: any[]) => ({
    ok: true,
    json: async () => ({ code: 0, data: { pages } }),
  });

  it('resolves cid of requested page index', async () => {
    const fetcher = vi.fn(async (url: string) => {
      expect(url).toBe('https://api.bilibili.com/x/web-interface/view?bvid=BV9');
      return viewResp([{ cid: 11 }, { cid: 22 }, { cid: 33 }]);
    });
    await expect(resolveBilibiliCid('BV9', 1, fetcher as any)).resolves.toBe(11);
    await expect(resolveBilibiliCid('BV9', 3, fetcher as any)).resolves.toBe(33);
  });

  it('falls back to first page when p out of range', async () => {
    const fetcher = vi.fn(async () => viewResp([{ cid: 11 }, { cid: 22 }]));
    await expect(resolveBilibiliCid('BV9', 99, fetcher as any)).resolves.toBe(11);
  });

  it('non-ok http → FETCH_FAILED', async () => {
    const fetcher = vi.fn(async () => ({ ok: false, status: 412 }));
    await expectErr(resolveBilibiliCid('BV9', 1, fetcher as any), 'FETCH_FAILED', '412');
  });

  it('non-zero api code → FETCH_FAILED', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ code: -404 }) }));
    await expectErr(resolveBilibiliCid('BV9', 1, fetcher as any), 'FETCH_FAILED', 'code=-404');
  });

  it('json parse failure → FETCH_FAILED', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => { throw new Error('bad'); } }));
    await expectErr(resolveBilibiliCid('BV9', 1, fetcher as any), 'FETCH_FAILED');
  });

  it('empty pages → FETCH_FAILED', async () => {
    const fetcher = vi.fn(async () => viewResp([]));
    await expectErr(resolveBilibiliCid('BV9', 1, fetcher as any), 'FETCH_FAILED');
  });
});

describe('resolveBilibiliPage', () => {
  const viewResp = (pages: any[], title = '整稿标题') => ({
    ok: true,
    json: async () => ({ code: 0, data: { title, pages } }),
  });

  it('view 数据按 bvid+fetcher 缓存：连续解析只打一次 API', async () => {
    const fetcher = vi.fn(async () => viewResp([{ cid: 11, part: 'P1' }, { cid: 22, part: 'P2' }]));
    const a = await resolveBilibiliPage('BV9', 1, fetcher as any);
    const b = await resolveBilibiliPage('BV9', 2, fetcher as any);
    expect(a.cid).toBe(11);
    expect(b.cid).toBe(22);
    expect(fetcher).toHaveBeenCalledTimes(1); // 第二次命中缓存
  });

  it('并发调用共享同一在飞请求', async () => {
    const fetcher = vi.fn(async () => viewResp([{ cid: 11 }]));
    const [a, b] = await Promise.all([
      resolveBilibiliPage('BV9', 1, fetcher as any),
      resolveBilibiliPage('BV9', 1, fetcher as any),
    ]);
    expect(a.cid).toBe(11);
    expect(b.cid).toBe(11);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('view 失败不留缓存——下次调用重新请求', async () => {
    let n = 0;
    const fetcher = vi.fn(async () => ++n === 1
      ? { ok: false, status: 412 }
      : viewResp([{ cid: 55 }]));
    await expectErr(resolveBilibiliPage('BV9', 1, fetcher as any), 'FETCH_FAILED', '412');
    await expect(resolveBilibiliPage('BV9', 1, fetcher as any)).resolves.toMatchObject({ cid: 55 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('多P时 p 与页面标题不符 → 按标题互含纠正分P', async () => {
    const fetcher = vi.fn(async () => viewResp([
      { cid: 11, part: 'SEVENTEEN水上乐园' },
      { cid: 22, part: '小岛经济学 上' },
    ]));
    // 请求 p=1 但页面标题明显属于 P2——title match 纠正
    const pg = await resolveBilibiliPage('BV9', 1, fetcher as any, '小岛经济学 上（完整版）_哔哩哔哩_bilibili');
    expect(pg.cid).toBe(22);
    expect(pg.p).toBe(2);
    expect(pg.partTitle).toBe('小岛经济学 上');
  });

  it('多P标题都不匹配 → 沿用原 p 不纠正', async () => {
    const fetcher = vi.fn(async () => viewResp([{ cid: 11, part: 'A' }, { cid: 22, part: 'B' }]));
    const pg = await resolveBilibiliPage('BV9', 2, fetcher as any, '完全无关的标题');
    expect(pg.cid).toBe(22);
    expect(pg.p).toBe(2);
  });

  it('短分P名不得劫持标题匹配——"8日"类短名误中长标题片段', async () => {
    // 页面标题"…8日真实观察"包含"8日"，若短名也参与互含会被 P2「8日」劫持
    const fetcher = vi.fn(async () => viewResp([
      { cid: 11, part: '格鲁吉亚免签国完整行程' },
      { cid: 22, part: '8日' },
    ]));
    const pg = await resolveBilibiliPage('BV9', 1, fetcher as any, '格鲁吉亚免签国但完全超出预期8日真实观察');
    expect(pg.cid).toBe(11);
    expect(pg.p).toBe(1);
  });
});
