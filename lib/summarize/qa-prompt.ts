import type { Prompt } from '../types';

export function buildQaPrompt(context: string, question: string, lang: 'zh' | 'en'): Prompt {
  const zh = lang === 'zh';
  return {
    system: zh
      ? '你是一个视频内容问答助手。基于提供的视频字幕内容回答用户问题。如果字幕中没有相关信息，明确说明，不要编造。回答简洁准确，可引用时间点。'
      : 'You are a video Q&A assistant. Answer based on the provided transcript. If the transcript lacks relevant info, say so clearly. Be concise; cite timestamps when relevant.',
    user: `${zh ? '视频字幕：' : 'Transcript:'}\n${context}\n\n${zh ? '用户问题：' : 'Question:'} ${question}`,
  };
}
