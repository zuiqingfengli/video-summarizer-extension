import { describe, it, expect, vi } from 'vitest';
import { parseBingHtml, buildSearchQuery, searchBing, searchWeb, searchWebDetailed, searchDuckDuckGo, parseDdgHtml, parseBingFallback } from '../lib/web-search';
import { buildQaPrompt, selectQaContext } from '../lib/summarize/qa-prompt';

const b64url = (s: string) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const BING_HTML = `
<html><body><ol id="b_results">
<li class="b_algo"><h2><a href="https://example.com/a">苏丹的游戏 &amp; 定价说明</a></h2><div class="b_caption"><p>该游戏目前售价 &lt;b&gt;68&lt;/b&gt; 元&#8230;</p></div></li>
<li class="b_algo"><h2><a href="https://example.com/b">第二条结果</a></h2><p>第二条摘要内容</p></li>
<li class="b_ans"><h2><a href="https://ignore.me/x">不该收的答案块</a></h2></li>
<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${b64url('https://real-site.com/deep?x=1')}&ntb=1">重定向包装链接</a></h2><p>经 ck/a 包装的摘要</p></li>
<li class="b_algo"><h2><a href="https://example.com/a">重复 URL 应去重</a></h2></li>
</ol></body></html>`;

describe('parseBingHtml', () => {
  it('解析 b_algo 结果块：标题/URL/摘要，忽略其他块类型并去重', () => {
    const hits = parseBingHtml(BING_HTML);
    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({ title: '苏丹的游戏 & 定价说明', url: 'https://example.com/a' });
    expect(hits[0].snippet).toContain('68');
    expect(hits[1].url).toBe('https://example.com/b');
    // ck/a 重定向包装解出真实地址
    expect(hits[2].url).toBe('https://real-site.com/deep?x=1');
  });

  it('垃圾/空 HTML → 空数组不抛错', () => {
    expect(parseBingHtml('')).toEqual([]);
    expect(parseBingHtml('<p>无结果页</p>')).toEqual([]);
  });

  it('非 http(s) 链接被丢弃', () => {
    const html = `<li class="b_algo"><h2><a href="javascript:alert(1)">钓鱼</a></h2><p>x</p></li>`;
    expect(parseBingHtml(html)).toEqual([]);
  });
});

describe('buildSearchQuery', () => {
  it('查询即用户输入原文，不掺视频标题', () => {
    expect(buildSearchQuery('肯尼亚')).toBe('肯尼亚');
    expect(buildSearchQuery('  多余   空格  ')).toBe('多余 空格');
    expect(buildSearchQuery('问'.repeat(200))).toHaveLength(160);
  });
});

describe('searchBing', () => {
  it('请求带 query/mkt 参数；HTTP 非 200 抛错', async () => {
    const f = vi.fn(async (url: any) => {
      const u = new URL(String(url));
      expect(u.searchParams.get('q')).toBe('test');
      expect(u.searchParams.get('mkt')).toBe('zh-CN');
      return { ok: true, text: async () => BING_HTML } as any;
    });
    const hits = await searchBing('test', 'zh', f as any);
    expect(hits).toHaveLength(3);
    const bad = vi.fn(async () => ({ ok: false, status: 503 }) as any);
    await expect(searchBing('x', 'en', bad as any)).rejects.toThrow('503');
  });
});

describe('buildQaPrompt + sources', () => {
  it('有来源时注入编号列表并要求标注 [n]；无来源时 prompt 不变', () => {
    const plain = buildQaPrompt('ctx', 'q', 'zh');
    expect(plain.system).not.toContain('联网');
    expect(plain.user).not.toContain('联网搜索结果');

    const p = buildQaPrompt('ctx', 'q', 'zh', [
      { title: '苏丹的游戏定价', url: 'https://store.example.com/x', snippet: '68 元' },
    ]);
    expect(p.system).toContain('[n]');
    expect(p.user).toContain('联网搜索结果');
    expect(p.user).toContain('[1] 苏丹的游戏定价（store.example.com）');
    expect(p.user).toContain('68 元');

    const en = buildQaPrompt('ctx', 'q', 'en', [{ title: 'T', url: 'https://a.b/c', snippet: 's' }]);
    expect(en.user).toContain('Web search results');
  });
  it('history：此前问答注入 prompt（多轮指代上下文）', () => {
    const p = buildQaPrompt('ctx', 'q', 'zh', { history: [{ q: '旧问', a: '旧答' }] });
    expect(p.user).toContain('此前的问答记录');
    expect(p.user).toContain('Q: 旧问');
    expect(p.user).toContain('A: 旧答');
    expect(p.system).toContain('追问');
    // 无历史时 prompt 不提历史
    const plain = buildQaPrompt('ctx', 'q', 'zh');
    expect(plain.user).not.toContain('问答记录');
  });
  it('sources + history 可同时注入', () => {
    const p = buildQaPrompt('ctx', 'q', 'zh', {
      sources: [{ title: 'T', url: 'https://a.b/c', snippet: 's' }],
      history: [{ q: '旧问', a: '旧答' }],
    });
    expect(p.user).toContain('联网搜索结果');
    expect(p.user).toContain('此前的问答记录');
  });
});

// DDG Lite 真实结构：result-link 锚点 + 紧随的 result-snippet td
const DDG_HTML = `
<table class="results">
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fx&amp;rut=abc" class='result-link'>示例标题 &amp; 实体</a></td></tr>
<tr><td class='result-snippet'>这是第一段摘要<b>加粗词</b>尾部</td></tr>
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fy&amp;rut=def" class='result-link'>第二条</a></td></tr>
<tr><td class='result-snippet'>第二条摘要</td></tr>
<tr><td><a href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)&amp;rut=z" class='result-link'>坏链接应丢</a></td></tr>
</table>`;

describe('parseDdgHtml', () => {
  it('解析 result-link/result-snippet 块，uddg 包装解码，非 http 链接丢弃', () => {
    const hits = parseDdgHtml(DDG_HTML);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({ url: 'https://example.com/x' });
    expect(hits[0].title).toContain('示例标题');
    expect(hits[0].snippet).toContain('加粗词');
    expect(hits[1].url).toBe('https://example.com/y');
  });
  it('垃圾 HTML → 空数组', () => {
    expect(parseDdgHtml('')).toEqual([]);
    expect(parseDdgHtml('<table></table>')).toEqual([]);
  });
});

describe('searchWeb 降级链', () => {
  it('Bing 有结果 → 不触发降级', async () => {
    const f = vi.fn(async () => ({ ok: true, text: async () => BING_HTML } as any));
    const hits = await searchWeb('q', 'zh', f as any);
    expect(hits).toHaveLength(3);
    expect(f).toHaveBeenCalledTimes(1); // 只打了 Bing
  });
  it('Bing 零结果（验证页）→ DDG Lite 兜底', async () => {
    const f = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('bing.com')) return { ok: true, text: async () => '<html>challenge</html>' } as any;
      if (u.includes('duckduckgo.com')) return { ok: true, text: async () => DDG_HTML } as any;
      throw new Error('unexpected ' + u);
    });
    const hits = await searchWeb('q', 'zh', f as any);
    expect(hits).toHaveLength(2);
    expect(hits[0].url).toBe('https://example.com/x');
  });
  it('Bing 抛错 → DDG 兜底；两源全挂 → 空数组（静默降级）', async () => {
    const bingDown = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('bing.com')) throw new Error('conn refused');
      return { ok: true, text: async () => DDG_HTML } as any;
    });
    expect(await searchWeb('q', 'zh', bingDown as any)).toHaveLength(2);
    const allDown = vi.fn(async () => { throw new Error('offline'); });
    expect(await searchWeb('q', 'zh', allDown as any)).toEqual([]);
  });
  it('searchDuckDuckGo 直接调用：POST lite 端点', async () => {
    const f = vi.fn(async (_url: any, init: any) => {
      expect(init.method).toBe('POST');
      expect(init.body).toContain('q=');
      return { ok: true, text: async () => DDG_HTML } as any;
    });
    expect(await searchDuckDuckGo('q 词', 'zh', f as any)).toHaveLength(2);
  });
});

describe('selectQaContext 相关性截断', () => {
  const line = (i: number) => `[${Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}] 普通内容行${i}`;
  it('未超限原样返回', () => {
    const ctx = '[0:00] short line';
    expect(selectQaContext(ctx, 'q', 1000, '…')).toBe(ctx);
  });
  it('超限时保留问题命中行而非砍尾（尾部答案不被丢）', () => {
    const lines = Array.from({ length: 100 }, (_, i) => line(i));
    lines[80] = '[1:20] 关于肯尼亚市场的细节说明';
    const out = selectQaContext(lines.join('\n'), '肯尼亚市场怎么样', 500, '…[省略]');
    expect(out).toContain('肯尼亚市场');
    expect(out).toContain(lines[0]);    // 首行锚点
    expect(out).toContain(lines[99]);   // 尾行锚点
    expect(out).toContain('[省略]');    // 段落空隙有省略标记
    expect(out.length).toBeLessThan(700);
  });
  it('命中行带 ±1 邻行（单句上下文）', () => {
    const lines = Array.from({ length: 50 }, (_, i) => line(i));
    lines[25] = '[0:25] 命中行关键词在此';
    const out = selectQaContext(lines.join('\n'), '关键词', 400, '…');
    expect(out).toContain(lines[24]); // 上一行
    expect(out).toContain(lines[25]);
    expect(out).toContain(lines[26]); // 下一行
  });
  it('问题无可分词/无命中 → 退回原截断行为', () => {
    const ctx = Array.from({ length: 30 }, (_, i) => line(i).repeat(40)).join('\n');
    const out = selectQaContext(ctx, '？？？', 300, '…[已截断]');
    expect(out.endsWith('…[已截断]')).toBe(true);
    const noHit = selectQaContext(ctx, 'zzznohit', 300, '…[已截断]');
    expect(noHit.endsWith('…[已截断]')).toBe(true);
  });
});

describe('parseBingHtml 宽松匹配（平台改版韧性）', () => {
  it('单引号 / 附加类名 / 属性顺序变化仍能解析', () => {
    const html = `
      <li data-x="1" class='b_algo extra'><h2><a class="t" href='https://a.example/1'>一</a></h2><p>s1</p></li>
      <li class="foo b_algo"><h2><a href="https://a.example/2">二</a></h2></li>`;
    const hits = parseBingHtml(html);
    expect(hits.map((h) => h.url)).toEqual(['https://a.example/1', 'https://a.example/2']);
    expect(hits[0].snippet).toContain('s1');
  });

  it('b_algo 改名后走通用兜底 h2>a，并剔除 Bing 自身链接', () => {
    const html = `
      <ol id="b_results">
        <li class="b_newresult"><h2><a href="https://good.example/x">正解</a></h2></li>
        <li><h2><a href="https://www.bing.com/images">Bing导航</a></h2></li>
      </ol>`;
    const hits = parseBingHtml(html);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ url: 'https://good.example/x', title: '正解', snippet: '' });
  });
});

describe('parseBingFallback', () => {
  it('无 b_algo 也能抽 h2>a，去重并封顶', () => {
    const html = Array.from({ length: 8 }, (_, i) => `<h2><a href="https://s.example/${i % 6}">t${i}</a></h2>`).join('');
    const hits = parseBingFallback(html);
    expect(hits.length).toBeLessThanOrEqual(5);
    expect(new Set(hits.map((h) => h.url)).size).toBe(hits.length);
  });
});

describe('searchWebDetailed 诊断', () => {
  it('Bing 零结果 → via ddg，并记录 bing 失败原因', async () => {
    const f = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('bing.com')) return { ok: true, text: async () => '<html>challenge</html>' } as any;
      return { ok: true, text: async () => DDG_HTML } as any;
    });
    const d = await searchWebDetailed('q', 'zh', f as any);
    expect(d.via).toBe('ddg');
    expect(d.hits).toHaveLength(2);
    expect(d.errors).toContainEqual({ source: 'bing', error: 'no results' });
  });

  it('两源全挂 → via none，记录两条错误', async () => {
    const f = vi.fn(async () => {
      throw new Error('offline');
    });
    const d = await searchWebDetailed('q', 'zh', f as any);
    expect(d.via).toBe('none');
    expect(d.hits).toEqual([]);
    expect(d.errors.map((e) => e.source)).toEqual(['bing', 'ddg']);
  });
});
