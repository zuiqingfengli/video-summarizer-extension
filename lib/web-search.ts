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

// 搜索降级结果：记录最终走了哪个源 + 各源失败原因，供诊断页「平台健康」记账。
// 平台改版常表现为「某源 0 结果 / 解析失败」，只有把失败显式带出来才能在诊断里看到，
// 而不是静默退化成"问答没有联网资料"。
export interface SearchDetail {
  hits: SearchHit[];
  via: 'bing' | 'ddg' | 'none';
  errors: { source: 'bing' | 'ddg'; error: string }[];
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// 搜索编排：Bing 主路 → 抛错或零结果时 DuckDuckGo Lite 兜底。
// Bing 偶尔会返回验证页/改版页面（解析出 0 条）；DDG 国内被墙，
// 仅在用户有代理时兜底成功——对主路径零影响，调用方把空数组当"搜索不可用"降级
export async function searchWebDetailed(
  query: string, lang: 'zh' | 'en' = 'zh',
  fetchImpl: typeof fetch = fetch,
): Promise<SearchDetail> {
  const errors: SearchDetail['errors'] = [];
  try {
    const hits = await searchBing(query, lang, fetchImpl);
    if (hits.length) return { hits, via: 'bing', errors };
    errors.push({ source: 'bing', error: 'no results' });
  } catch (e) {
    errors.push({ source: 'bing', error: errMsg(e) });
  }
  try {
    const hits = await searchDuckDuckGo(query, lang, fetchImpl);
    if (hits.length) return { hits, via: 'ddg', errors };
    errors.push({ source: 'ddg', error: 'no results' });
  } catch (e) {
    errors.push({ source: 'ddg', error: errMsg(e) });
  }
  return { hits: [], via: 'none', errors };
}

export async function searchWeb(
  query: string, lang: 'zh' | 'en' = 'zh',
  fetchImpl: typeof fetch = fetch,
): Promise<SearchHit[]> {
  return (await searchWebDetailed(query, lang, fetchImpl)).hits;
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
  for (;;) {
    const m = re.exec(html);
    if (!m) break;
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
  const hits = parseBingBlocks(html);
  // b_algo 结构若被平台改版（换 class 名 / 单引号 / 属性顺序），主解析会得 0——
  // 退到「结果区内的 h2>a」通用抽取，宁可少几条也别整段静默丢失
  return hits.length ? hits : parseBingFallback(html);
}

// 宽松匹配 b_algo 结果块：允许单/双引号、附加类名、属性顺序变化
function parseBingBlocks(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const src = String(html);
  const blocks = src.split(/<li\b[^>]*class\s*=\s*['"][^'"]*\bb_algo\b[^'"]*['"][^>]*>/i).slice(1);
  for (const raw of blocks) {
    // 遇到下一个结果块/非结果块即止（b_* 或 li 边界），避免跨块吸摘要
    const block = raw.split(/<li\b[^>]*class\s*=\s*['"][^'"]*\bb_/i)[0];
    const a = block.match(/<h2[^>]*>[\s\S]*?<a\b[^>]*href\s*=\s*['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const url = normalizeBingUrl(a[1]);
    if (!url || seen.has(url)) continue;
    const title = stripHtml(a[2]).slice(0, TITLE_MAX);
    if (!title) continue;
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    hits.push({ title, url, snippet: stripHtml(p?.[1] ?? '').slice(0, SNIPPET_MAX) });
    seen.add(url);
    if (hits.length >= MAX_HITS) break;
  }
  return hits;
}

// 通用兜底：直接抓结果区里的 <h2><a href> 组合（b_algo 失配时仍能拿到链接）。
// 摘要留空——宁缺毋滥；剔除 Bing 自身域名，避免把导航当结果。
export function parseBingFallback(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const src = String(html);
  const re = /<h2[^>]*>[\s\S]*?<a\b[^>]*href\s*=\s*['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
  for (;;) {
    const m = re.exec(src);
    if (!m) break;
    const url = normalizeBingUrl(m[1]);
    if (!url || seen.has(url)) continue;
    if (/^https?:\/\/([a-z0-9-]+\.)*bing\.com\//i.test(url)) continue;
    const title = stripHtml(m[2]).slice(0, TITLE_MAX);
    if (!title) continue;
    hits.push({ title, url, snippet: '' });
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
