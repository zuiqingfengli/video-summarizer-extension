// 问答联网搜索：Bing 网页搜索——国内直连（自动跳 cn.bing.com）、服务端渲染
// HTML、免 API key。SW 无 DOMParser，b_algo 结果块结构多年稳定，用正则解析。
// 返回的标题/摘要全是页面侧不可信内容——只当参考资料注入 prompt，绝不渲染成 HTML。

export interface SearchHit { title: string; url: string; snippet: string }

const MAX_HITS = 5;
const SNIPPET_MAX = 180;
const TITLE_MAX = 120;
const FETCH_TIMEOUT_MS = 8_000;

// 查询就是用户输入的原文——不掺视频标题：标题词（如"我们"这类高频词/作品名）
// 会劫持搜索主题，实测整页结果跑偏。想要带语境的问题，用户自己写完整即可
export function buildSearchQuery(question: string): string {
  return question.trim().replace(/\s+/g, ' ').slice(0, 160);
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

// 搜索编排：Bing 主路 → 抛错或零结果时 DuckDuckGo Lite 兜底。
// Bing 偶尔会返回验证页/改版页面（解析出 0 条）；DDG 国内被墙，
// 仅在用户有代理时兜底成功——对主路径零影响，调用方把空数组当"搜索不可用"降级
export async function searchWeb(
  query: string, lang: 'zh' | 'en' = 'zh',
  fetchImpl: typeof fetch = fetch,
): Promise<SearchHit[]> {
  try {
    const hits = await searchBing(query, lang, fetchImpl);
    if (hits.length) return hits;
  } catch { /* Bing 故障/网络断 → 降级源接手 */ }
  try { return await searchDuckDuckGo(query, lang, fetchImpl); } catch { return []; }
}

// DDG Lite：纯 HTML 表格结果页，POST q= 查询。大陆被墙，是代理用户的兜底源
export async function searchDuckDuckGo(
  query: string, _lang: 'zh' | 'en' = 'zh',
  fetchImpl: typeof fetch = fetch,
): Promise<SearchHit[]> {
  const res = await fetchImpl('https://lite.duckduckgo.com/lite/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
    body: `q=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`DDG HTTP ${res.status}`);
  return parseDdgHtml(await res.text());
}

// lite 结构：<a class='result-link' href='//duckduckgo.com/l/?uddg=…'>标题</a>
// 摘要紧随其后的 <td class='result-snippet'>…</td>
export function parseDdgHtml(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const re = /<a\b[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (!/class\s*=\s*['"][^'"]*result-link/.test(m[0])) continue;
    const href = /href\s*=\s*['"]([^'"]+)['"]/.exec(m[0])?.[1] ?? '';
    const url = decodeDdgUrl(href);
    if (!url || seen.has(url)) continue;
    const title = stripHtml(m[1]).slice(0, TITLE_MAX);
    if (!title) continue;
    // 摘要块锚在链接之后不远处；限窗 3000 字符防误吸到下个结果
    const after = html.slice(m.index + m[0].length, m.index + m[0].length + 3000);
    const snip = /<td[^>]*class\s*=\s*['"][^'"]*result-snippet['"][^>]*>([\s\S]*?)<\/td>/.exec(after);
    hits.push({ title, url, snippet: stripHtml(snip?.[1] ?? '').slice(0, SNIPPET_MAX) });
    seen.add(url);
    if (hits.length >= MAX_HITS) break;
  }
  return hits;
}

// DDG 结果链接形如 //duckduckgo.com/l/?uddg=<encodeURIComponent 目标>&rut=…
// ——抽出真实目标；个别结果直接是真链接（无包装）时原样返回
function decodeDdgUrl(href: string): string | null {
  const u = stripHtml(href);
  if (!u) return null;
  const abs = u.startsWith('//') ? `https:${u}` : u;
  try {
    const p = new URL(abs);
    if (p.hostname.endsWith('duckduckgo.com') && p.pathname.startsWith('/l')) {
      const target = p.searchParams.get('uddg');
      return target && /^https?:/i.test(target) ? target : null;
    }
    return /^https?:/i.test(abs) ? abs : null;
  } catch { return null; }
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
