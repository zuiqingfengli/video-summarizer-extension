import { describe, it, expect, vi } from 'vitest';
import { parseBingHtml, buildSearchQuery, searchBing } from '../lib/web-search';
import { buildQaPrompt } from '../lib/summarize/qa-prompt';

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
