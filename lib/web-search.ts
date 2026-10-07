// 问答联网搜索：Bing 网页搜索——国内直连（自动跳 cn.bing.com）、服务端渲染
// HTML、免 API key。SW 无 DOMParser，b_algo 结果块结构多年稳定，用正则解析。
// 返回的标题/摘要全是页面侧不可信内容——只当参考资料注入 prompt，绝不渲染成 HTML。

export interface SearchHit { title: string; url: string; snippet: string }

const MAX_HITS = 5;
const SNIPPET_MAX = 180;
const TITLE_MAX = 120;
const FETCH_TIMEOUT_MS = 8_000;

// 短问题大多缺主语（"这个多少钱"）——附视频标题补领域语境，但问题必须在前：
// Bing 靠前词定查询主题，标题前置会被"我们"这类高频词/作品名劫持整个搜索。
// 标题开头的人称代词顺手剥掉（"我们在肯尼亚…"→"在肯尼亚…"）——同样防劫持
export function buildSearchQuery(question: string, videoTitle?: string): string {
  const q = question.trim().slice(0, 140);
  const t = (videoTitle ?? '')
    .replace(/^\s*(我们|你们|大家|咱们|他们|她们|up主|本视频)\s*/i, '')
    .trim().replace(/\s+/g, ' ').slice(0, 50);
  return (q.length > 60 || !t ? q : `${q} ${t}`).slice(0, 160);
}

export async function searchBing(
  query: string, lang: 'zh' | 'en' = 'zh',
  fetchImpl: typeof fetch = fetch,
): Promise<SearchHit[]> {
  const u = new URL('https://www.bing.com/search');
  u.searchParams.set('q', query);
  u.searchParams.set('count', '10');
  u.searchParams.set('mkt', lang === 'zh' ? 'zh-CN' : 'en-US');
  u.searchParams.set('setlang', lang === 'zh' ? 'zh-Hans' : 'en');
  const res = await fetchImpl(u.toString(), {
    headers: {
      Accept: 'text/html',
      'Accept-Language': lang === 'zh' ? 'zh-CN,zh;q=0.9' : 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Bing HTTP ${res.status}`);
  return parseBingHtml(await res.text());
}

export function parseBingHtml(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  // 按结果块切分（而非匹配到首个 </li>）——b_algo 内可能嵌套深链列表，
  // 过早截断会丢 snippet
  const blocks = String(html).split(/<li class="b_algo"[^>]*>/).slice(1);
  for (const raw of blocks) {
    const block = raw.split(/<li class="b_/)[0];
    const a = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const url = normalizeBingUrl(a[1]);
    if (!url || seen.has(url)) continue;
    const title = stripHtml(a[2]).slice(0, TITLE_MAX);
    if (!title) continue;
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    hits.push({ title, url, snippet: stripHtml(p?.[1] ?? '').slice(0, SNIPPET_MAX) });
    seen.add(url);
    if (hits.length >= MAX_HITS) break;
  }
  return hits;
}

// b_algo 的 href 通常是真实目标，但部分场景 Bing 会包 /ck/a?u=a1<base64url>
// 重定向——来源列表要给用户可点的真链接，两种形态都归一化
function normalizeBingUrl(href: string): string | null {
  try {
    const u = new URL(stripHtml(href), 'https://www.bing.com');
    if (u.hostname.endsWith('bing.com') && u.pathname.startsWith('/ck/')) {
      const enc = u.searchParams.get('u') ?? '';
      const real = enc.startsWith('a1') ? decodeB64Url(enc.slice(2)) : null;
      return real && /^https?:/i.test(real) ? real : null;
    }
    return /^https?:/i.test(u.href) ? u.href : null;
  } catch { return null; }
}

function decodeB64Url(s: string): string | null {
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    // atob 出的是 Latin-1 字节流——中文 URL 经 UTF-8 编码需二次解码
    return decodeURIComponent([...bin].map(c => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join(''));
  } catch {
    try { return atob(s.replace(/-/g, '+').replace(/_/g, '/')); } catch { return null; }
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
};
function stripHtml(s: string): string {
  return String(s)
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
      const k = String(e).toLowerCase();
      if (k.startsWith('#x')) return String.fromCodePoint(parseInt(k.slice(2), 16));
      if (k.startsWith('#')) return String.fromCodePoint(parseInt(k.slice(1), 10));
      return ENTITIES[k] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}
