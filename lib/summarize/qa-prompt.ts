import type { Prompt } from '../types';
import type { SearchHit } from '../web-search';

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

// 检索分词：拉丁/数字成词；中日韩取「单字 + 相邻双字」——双字提升专名/短语
// 权重，单字保召回；去重作为检索词集。
export function queryTerms(text: string): string[] {
  const lower = text.toLowerCase();
  const terms: string[] = [];
  for (const w of lower.match(/[a-z0-9]+/g) ?? []) terms.push(w);
  for (const run of lower.match(/[\u3400-\u9fff]+/g) ?? []) {
    for (let i = 0; i < run.length; i++) {
      terms.push(run[i]);
      if (i + 1 < run.length) terms.push(run.slice(i, i + 2));
    }
  }
  return [...new Set(terms)];
}

function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = hay.indexOf(needle, from);
    if (idx === -1) break;
    count++;
    from = idx + needle.length;
  }
  return count;
}

// 逐行 BM25：idf 自动压低高频常用字权重，避免旧实现「任一常用字命中即全选」；
// tf 饱和 + 行长归一化，防止长句仅靠字数喧宾夺主。
export function bm25Scores(lines: string[], terms: string[]): number[] {
  const n = lines.length;
  const lower = lines.map(l => l.toLowerCase());
  const lens = lower.map(l => l.length);
  const avg = lens.reduce((a, b) => a + b, 0) / n || 1;
  const k1 = 1.5;
  const b = 0.75;
  const idf = new Map<string, number>();
  for (const t of terms) {
    let df = 0;
    for (const l of lower) if (l.includes(t)) df++;
    idf.set(t, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
  }
  const scores = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    const l = lower[i];
    let s = 0;
    for (const t of terms) {
      const tf = countOccurrences(l, t);
      if (!tf) continue;
      const denom = tf + k1 * (1 - b + (b * lens[i]) / avg);
      s += (idf.get(t) as number) * ((tf * (k1 + 1)) / denom);
    }
    scores[i] = s;
  }
  return scores;
}

// 长上下文选择：无脑砍尾会把"问题恰好指向后半段"的内容丢掉（长视频常超预算）。
// 用 BM25 对问题词逐行打分，按相关度择优保留到预算内——比旧「词重叠即全选」
// 精度更高；命中行连带 ±1 邻行（单句没有上下文读不懂），保持时间顺序，
// 行间空隙用 marker 标省略；首尾锚点恒保留（开头主题、结尾结论）。
// 无命中/问题无可分词时退回原截断行为。
export function selectQaContext(context: string, question: string, maxChars: number, marker: string): string {
  if (context.length <= maxChars) return context;
  const lines = context.split('\n');
  if (lines.length < 4) return context.slice(0, maxChars) + marker;
  const terms = queryTerms(question);
  if (!terms.length) return context.slice(0, maxChars) + marker;
  const scores = bm25Scores(lines, terms);
  const ranked = scores
    .map((s, i) => ({ s, i }))
    .filter(x => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i);
  if (!ranked.length) return context.slice(0, maxChars) + marker;
  const keep = new Array<boolean>(lines.length).fill(false);
  keep[0] = true; // 首行锚点
  keep[lines.length - 1] = true; // 尾行锚点
  let size = lines[0].length + 1 + lines[lines.length - 1].length + 1;
  for (const { i } of ranked) {
    const take = [i - 1, i, i + 1].filter(j => j >= 0 && j < lines.length && !keep[j]);
    if (!take.length) continue;
    const inc = take.reduce((a, j) => a + lines[j].length + 1, 0);
    if (size + inc > maxChars) continue;
    for (const j of take) keep[j] = true;
    size += inc;
  }
  const out: string[] = [];
  let used = 0;
  let skipped = false;
  for (let i = 0; i < lines.length; i++) {
    if (!keep[i]) { skipped = true; continue; }
    const extra = (skipped && out.length ? marker.length + 1 : 0) + lines[i].length + 1;
    if (used + extra > maxChars) { skipped = true; continue; }
    if (skipped && out.length) out.push(marker); // 段落间省略标记
    skipped = false;
    out.push(lines[i]);
    used += extra;
  }
  if (skipped) out.push(marker); // 尾部没装下也要收尾标记
  return out.join('\n');
}

export interface QaPromptExtra {
  /** 联网搜索结果（编号注入，不可信外部内容） */
  sources?: SearchHit[];
  /** 本视频此前的问答记录——多轮追问（"为什么""展开说说"）的指代上下文 */
  history?: { q: string; a: string }[];
  /** 视频标题——注入后帮助模型定位主体、抑制对说话人/嘉宾姓名的臆测 */
  title?: string;
}

// 联网结果是不可信页面内容——以编号列表形式注入，system 显式要求标注来源。
// 只在真有结果时才提"联网"二字：搜索结果为空时提示词保持不变，避免模型
// 面对不存在的 [n] 编号产生困惑/幻觉引用
export function buildQaPrompt(context: string, question: string, lang: 'zh' | 'en', extra?: QaPromptExtra | SearchHit[]): Prompt {
  // 兼容旧签名：第 4 参直接传 sources 数组
  const sources = Array.isArray(extra) ? extra : extra?.sources;
  const history = Array.isArray(extra) ? undefined : extra?.history;
  const title = Array.isArray(extra) ? undefined : extra?.title;
  const zh = lang === 'zh';
  const srcBlock = sources?.length
    ? `${zh ? '联网搜索结果：' : 'Web search results:'}\n${sources.map((s, i) =>
        `[${i + 1}] ${s.title}${hostOf(s.url) ? `（${hostOf(s.url)}）` : ''}\n    ${s.snippet}`).join('\n')}`
    : '';
  const histBlock = history?.length
    ? `${zh ? '此前的问答记录（供参考，用户可能追问其中内容）：' : 'Previous Q&A on this video (for context; the user may follow up on it):'}\n${history.map(h => `Q: ${h.q}\nA: ${h.a}`).join('\n')}`
    : '';
  const system = zh
    ? `你是一个视频内容问答助手。基于提供的视频字幕内容回答用户问题${srcBlock ? '，并可结合联网搜索结果——引用搜索结果中的信息时在句末标注对应编号 [n]' : ''}${histBlock ? '；此前的问答记录可作为上下文，追问中的代词/省略指代向它看齐' : ''}。如果字幕${srcBlock ? '和搜索结果' : ''}中没有相关信息，明确说明，不要编造。回答用纯文本，不要使用 Markdown 标记（如 **、*、#）；不要臆测字幕中未出现的说话人/嘉宾姓名。回答简洁准确，可引用时间点。`
    : `You are a video Q&A assistant. Answer based on the provided video transcript${srcBlock ? ' and the web search results — cite them inline with [n] when using web info' : ''}${histBlock ? '; earlier Q&A is provided as context — resolve pronouns/ellipsis in follow-ups against it' : ''}. If ${srcBlock ? 'neither covers' : 'the transcript lacks'} the relevant info, say so clearly. Answer in plain text without Markdown markers (**, *, #); do not invent speaker/guest names not present in the transcript. Be concise; cite timestamps when relevant.`;
  const parts: string[] = [];
  if (title) parts.push(`${zh ? '视频标题：' : 'Video title: '}${title}`);
  parts.push(`${zh ? '视频字幕：' : 'Transcript:'}\n${context}`);
  if (histBlock) parts.push(histBlock);
  if (srcBlock) parts.push(srcBlock);
  parts.push(`${zh ? '用户问题：' : 'Question:'} ${question}`);
  return { system, user: parts.join('\n\n') };
}
