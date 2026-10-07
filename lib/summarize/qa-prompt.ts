import type { Prompt } from '../types';
import type { SearchHit } from '../web-search';

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

// 联网结果是不可信页面内容——以编号列表形式注入，system 显式要求标注来源。
// 只在真有结果时才提"联网"二字：搜索结果为空时提示词保持不变，避免模型
// 面对不存在的 [n] 编号产生困惑/幻觉引用
export function buildQaPrompt(context: string, question: string, lang: 'zh' | 'en', sources?: SearchHit[]): Prompt {
  const zh = lang === 'zh';
  const srcBlock = sources?.length
    ? `${zh ? '联网搜索结果：' : 'Web search results:'}\n${sources.map((s, i) =>
        `[${i + 1}] ${s.title}${hostOf(s.url) ? `（${hostOf(s.url)}）` : ''}\n    ${s.snippet}`).join('\n')}`
    : '';
  const system = zh
    ? `你是一个视频内容问答助手。基于提供的视频字幕内容回答用户问题${srcBlock ? '，并可结合联网搜索结果——引用搜索结果中的信息时在句末标注对应编号 [n]' : ''}。如果字幕${srcBlock ? '和搜索结果' : ''}中没有相关信息，明确说明，不要编造。回答简洁准确，可引用时间点。`
    : `You are a video Q&A assistant. Answer based on the provided video transcript${srcBlock ? ' and the web search results — cite them inline with [n] when using web info' : ''}. If ${srcBlock ? 'neither covers' : 'the transcript lacks'} the relevant info, say so clearly. Be concise; cite timestamps when relevant.`;
  const parts = [`${zh ? '视频字幕：' : 'Transcript:'}\n${context}`];
  if (srcBlock) parts.push(srcBlock);
  parts.push(`${zh ? '用户问题：' : 'Question:'} ${question}`);
  return { system, user: parts.join('\n\n') };
}
