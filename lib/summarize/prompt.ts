import type { Prompt } from '../types';
import type { TranscriptChunk } from './transcript';

const SCHEMA = `严格只输出 JSON（不要 markdown 代码块），结构：
{"verdict":"一句话观看判定","tldr":"一句话总结","keyPoints":["要点"],"chapters":[{"ts":123,"title":"章节标题","summary":"该章节要点"}]}
verdict 用「值得看：…」「选择性看：…」「可跳过：…」三种之一开头，后跟≤20字理由（依据信息密度/观点新颖度/是否水时长）。
chapters.ts 必须是字幕中出现的时间点，用秒数表示（例如字幕行 [1:23] 对应 ts:83，[1:02:03] 对应 ts:3723）。
chapters.ts 互不相同且按时间递增；内容连续的段落合并成一章，宁可少而准。`;

const LANG = { zh: '请用中文输出所有文本。', en: 'Write all output in English.' };
// 自定义要求追加在 schema 之后（不覆盖输出结构，只调要求侧重）
const customBlock = (custom?: string) =>
  custom?.trim() ? `\n附加要求（在遵守上方 JSON 结构的前提下满足）：\n${custom.trim()}` : '';

export function buildFinalPrompt(transcript: string, lang: 'zh' | 'en', custom?: string): Prompt {
  return {
    system: `你是视频内容总结助手。用户给你带时间戳的视频字幕，字幕时间戳格式为 [mm:ss] 或 [h:mm:ss]（超过 1 小时）。
${LANG[lang]}
${SCHEMA}${customBlock(custom)}`,
    user: `以下是完整字幕：\n${transcript}`,
  };
}

export function buildNotesPrompt(chunk: TranscriptChunk | string, index: number, total: number, lang: 'zh' | 'en'): Prompt {
  const text = typeof chunk === 'string' ? chunk : chunk.text;
  return {
    system: `你是视频内容笔记助手。提取该段字幕的关键信息，保留重要时间点（字幕时间戳格式为 [mm:ss] 或 [h:mm:ss]，超过 1 小时）。${LANG[lang]} 输出要点列表（纯文本，不用 JSON）。`,
    user: `这是第 ${index}/${total} 段字幕：\n${text}`,
  };
}

export function buildReducePrompt(notes: string, lang: 'zh' | 'en', custom?: string): Prompt {
  return {
    system: `你是视频内容总结助手。用户给你一份按时间顺序的多段视频笔记。
${LANG[lang]}
${SCHEMA}${customBlock(custom)}`,
    user: `以下是分段笔记，请合并为最终总结：\n${notes}`,
  };
}

export function buildRepairPrompt(broken: string, lang: 'zh' | 'en'): Prompt {
  return {
    system: `把用户给出的内容修复为合法 JSON 并输出，不得改变含义。${SCHEMA.replace('严格只输出 JSON（不要 markdown 代码块），结构：', '目标结构：')}\n${LANG[lang]}`,
    user: broken,
  };
}
