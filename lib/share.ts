import { browser } from 'wxt/browser';
import type { KVStore, Summary } from './types';
import { fmtTs } from './summarize/transcript';

// Telegraph 匿名发布：免 OAuth、免后端。createAccount 一次拿 access_token 存本地，
// 之后 createPage 直接发。只上传总结正文+标题+源链接，不含 API key/transcript。
const API = 'https://api.telegra.ph';
const TOKEN_KEY = 'telegraphToken';

type TeleNode = { tag: string; attrs?: Record<string, string>; children?: (string | TeleNode)[] };

function summaryToNodes(s: Summary, sourceUrl: string): TeleNode[] {
  const nodes: TeleNode[] = [];
  if (sourceUrl) {
    nodes.push({ tag: 'p', children: [{ tag: 'a', attrs: { href: sourceUrl }, children: [sourceUrl] }] });
  }
  if (s.rawText) {
    nodes.push({ tag: 'p', children: [s.rawText] });
    return nodes;
  }
  nodes.push({ tag: 'h3', children: ['概述'] }, { tag: 'p', children: [s.tldr] });
  if (s.keyPoints.length) {
    nodes.push(
      { tag: 'h3', children: ['要点'] },
      { tag: 'ul', children: s.keyPoints.map(k => ({ tag: 'li', children: [k] })) },
    );
  }
  for (const c of s.chapters) {
    nodes.push(
      { tag: 'h4', children: [`[${fmtTs(c.ts)}] ${c.title}`] },
      { tag: 'p', children: [c.summary] },
    );
  }
  return nodes;
}

async function telegraphToken(storage: KVStore, fetcher: typeof fetch): Promise<string> {
  const r = await storage.get(TOKEN_KEY);
  if (r?.[TOKEN_KEY]) return r[TOKEN_KEY] as string;
  const res = await fetcher(`${API}/createAccount?short_name=vidsum&author_name=VideoSummarizer`);
  if (!res.ok) throw new Error(`Telegraph 账号创建失败 HTTP${res.status}`);
  const j = await res.json() as any;
  const token = j?.result?.access_token;
  if (!token) throw new Error('Telegraph 账号创建失败');
  await storage.set({ [TOKEN_KEY]: token });
  return token;
}

export async function shareSummaryToTelegraph(
  s: Summary, title: string, sourceUrl: string,
  storage: KVStore = browser.storage.local,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  // telegra.ph 大陆不可直连——网络层失败时给出可行动提示而非裸 Failed to fetch
  const net = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    try {
      return await fetcher(input, init);
    } catch (e) {
      throw new Error(`Telegraph 连接失败——该服务需代理访问（${String((e as Error)?.message ?? e).slice(0, 80)}）`);
    }
  };
  const token = await telegraphToken(storage, net);
  // POST form body：content 放 query 会把长总结的 URL 撑爆
  const body = new URLSearchParams({
    access_token: token,
    title: title.slice(0, 256),
    content: JSON.stringify(summaryToNodes(s, sourceUrl)),
    return_content: 'false',
  });
  const res = await net(`${API}/createPage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`Telegraph 发布失败 HTTP${res.status}`);
  const j = await res.json() as any;
  if (!j?.ok || !j.result?.url) throw new Error(j?.error ?? 'Telegraph 发布失败');
  return j.result.url as string;
}
