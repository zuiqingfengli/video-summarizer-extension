import type { Prompt } from '../types';
import type { SearchHit } from '../web-search';

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

// 长上下文选择：无脑砍尾会把"问题恰好指向后半段"的内容丢掉（长视频常超预算）。
// 按与问题的词重叠度选行——命中行 ±1 邻行（单句没有上下文读不懂），
// 顺序保持，行首时间戳让引用仍可用；行间空隙用 marker 标省略，保持时序可读。
// 无命中/问题无可分词时退回原截断行为
export function selectQaContext(context: string, question: string, maxChars: number, marker: string): string {
  if (context.length <= maxChars) return context;
  const lines = context.split('\n');
  if (lines.length < 4) return context.slice(0, maxChars) + marker;
  // 中英通用分词：拉丁字母/数字成词，中日韩字单独成词（单字噪声大但相对打分够用）
  const tokens = question.toLowerCase().match(/[a-z0-9]+|[㐀-鿿]/g) ?? [];
  if (!tokens.length) return context.slice(0, maxChars) + marker;
  const keep = new Array<boolean>(lines.length).fill(false);
  let scored = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].toLowerCase();
    if (tokens.some(t => l.includes(t))) {
      keep[i] = true; scored++;
      if (i > 0) keep[i - 1] = true;
      if (i + 1 < lines.length) keep[i + 1] = true;
    }
  }
  if (!scored) return context.slice(0, maxChars) + marker;
  keep[0] = true; keep[lines.length - 1] = true; // 首尾锚点：开头主题、结尾结论永远保留
  const out: string[] = [];
  let size = 0, skipped = false;
  for (let i = 0; i < lines.length; i++) {
    if (!keep[i]) { skipped = true; continue; }
    const extra = (skipped && out.length ? marker.length + 1 : 0) + lines[i].length + 1;
    if (size + extra > maxChars) { skipped = true; continue; }
    if (skipped && out.length) out.push(marker); // 段落间省略标记
    skipped = false;
    out.push(lines[i]);
    size += extra;
  }
  if (skipped) out.push(marker); // 尾部没装下也要收尾标记
  return out.join('\n');
}

export interface QaPromptExtra {
  /** 联网搜索结果（编号注入，不可信外部内容） */
  sources?: SearchHit[];
  /** 本视频此前的问答记录——多轮追问（"为什么""展开说说"）的指代上下文 */
  history?: { q: string; a: string }[];
}

// 联网结果是不可信页面内容——以编号列表形式注入，system 显式要求标注来源。
// 只在真有结果时才提"联网"二字：搜索结果为空时提示词保持不变，避免模型
// 面对不存在的 [n] 编号产生困惑/幻觉引用
export function buildQaPrompt(context: string, question: string, lang: 'zh' | 'en', extra?: QaPromptExtra | SearchHit[]): Prompt {
  // 兼容旧签名：第 4 参直接传 sources 数组
  const sources = Array.isArray(extra) ? extra : extra?.sources;
  const history = Array.isArray(extra) ? undefined : extra?.history;
  const zh = lang === 'zh';
  const srcBlock = sources?.length
    ? `${zh ? '联网搜索结果：' : 'Web search results:'}\n${sources.map((s, i) =>
        `[${i + 1}] ${s.title}${hostOf(s.url) ? `（${hostOf(s.url)}）` : ''}\n    ${s.snippet}`).join('\n')}`
    : '';
  const histBlock = history?.length
    ? `${zh ? '此前的问答记录（供参考，用户可能追问其中内容）：' : 'Previous Q&A on this video (for context; the user may follow up on it):'}\n${history.map(h => `Q: ${h.q}\nA: ${h.a}`).join('\n')}`
    : '';
  const system = zh
    ? `你是一个视频内容问答助手。基于提供的视频字幕内容回答用户问题${srcBlock ? '，并可结合联网搜索结果——引用搜索结果中的信息时在句末标注对应编号 [n]' : ''}${histBlock ? '；此前的问答记录可作为上下文，追问中的代词/省略指代向它看齐' : ''}。如果字幕${srcBlock ? '和搜索结果' : ''}中没有相关信息，明确说明，不要编造。回答简洁准确，可引用时间点。`
    : `You are a video Q&A assistant. Answer based on the provided video transcript${srcBlock ? ' and the web search results — cite them inline with [n] when using web info' : ''}${histBlock ? '; earlier Q&A is provided as context — resolve pronouns/ellipsis in follow-ups against it' : ''}. If ${srcBlock ? 'neither covers' : 'the transcript lacks'} the relevant info, say so clearly. Be concise; cite timestamps when relevant.`;
  const parts = [`${zh ? '视频字幕：' : 'Transcript:'}\n${context}`];
  if (histBlock) parts.push(histBlock);
  if (srcBlock) parts.push(srcBlock);
  parts.push(`${zh ? '用户问题：' : 'Question:'} ${question}`);
  return { system, user: parts.join('\n\n') };
}
