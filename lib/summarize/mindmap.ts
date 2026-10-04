import type { LLMProvider, MindmapNode, Prompt } from '../types';
import { VideoSummaryError } from '../types';
import { parseJsonLenient } from './parse';

export const MINDMAP_MAX_DEPTH = 3; // 根→分支→细节
export const MINDMAP_MAX_NODES = 30;

const SCHEMA = `严格只输出 JSON（不要 markdown 代码块），结构：
{"title":"中心主题","children":[{"title":"分支","children":[{"title":"细节"}]}]}
层级最多 3 层（根→分支→细节），总节点不超过 30 个，title 用简短短语（不超过 20 字）。`;

const SCHEMA_EN = `Output strict JSON only (no markdown fence), shape:
{"title":"root topic","children":[{"title":"branch","children":[{"title":"leaf"}]}]}
Max depth 3 (root→branch→leaf), at most 30 nodes total, titles are short phrases (≤20 chars).`;

export function buildMindmapPrompt(context: string, lang: 'zh' | 'en'): Prompt {
  const zh = lang === 'zh';
  return {
    system: zh
      ? `你是视频结构化助手。基于视频字幕生成思维导图。\n${SCHEMA}`
      : `You are a video structuring assistant. Build a mind map from the transcript.\n${SCHEMA_EN}`,
    user: `${zh ? '视频字幕：' : 'Transcript:'}\n${context}`,
  };
}

// 与 buildRepairPrompt 同思路，但目标 schema 是思维导图
export function buildMindmapRepairPrompt(broken: string, lang: 'zh' | 'en'): Prompt {
  const zh = lang === 'zh';
  return {
    system: zh
      ? `把用户给出的内容修复为合法 JSON 并输出，不得改变含义。目标结构：${SCHEMA}`
      : `Fix the user content into valid JSON without changing its meaning. Target shape: ${SCHEMA_EN}`,
    user: broken,
  };
}

// 容错策略同 parseSummaryJson：剥 fence → 宽松 JSON → 顶层必须是对象；
// 递归校验节点形状（title 强制 string、children 必须数组且递归过滤），超深/超节点直接截断
export function parseMindmapJson(raw: string): MindmapNode {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const j = parseJsonLenient(cleaned);
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    throw new Error('mindmap JSON top level must be an object');
  }
  let count = 0;
  const convert = (n: any, depth: number): MindmapNode | null => {
    if (!n || typeof n !== 'object' || Array.isArray(n) || count >= MINDMAP_MAX_NODES) return null;
    count++;
    const node: MindmapNode = { title: String(n.title ?? '') };
    if (depth < MINDMAP_MAX_DEPTH && Array.isArray(n.children)) {
      const children = n.children
        .map((c: any) => convert(c, depth + 1))
        .filter((c: MindmapNode | null): c is MindmapNode => c !== null);
      if (children.length) node.children = children;
    }
    return node;
  };
  const root = convert(j, 1);
  if (!root) throw new Error('mindmap root invalid');
  return root;
}

// 合法但语义为空的 JSON（'{}' 等）不算解析成功——与 summarize 的 'empty summary' 策略一致
function tryParse(raw: string): MindmapNode {
  const m = parseMindmapJson(raw);
  if (!m.title && !(m.children?.length)) throw new Error('empty mindmap');
  return m;
}

// 与 summarize/index.ts 的 callAndParse 同骨架：解析失败 → repair prompt 再试一次 → 仍失败抛 LLM_FAILED
export async function generateMindmap(provider: LLMProvider, context: string, lang: 'zh' | 'en'): Promise<MindmapNode> {
  const raw = await provider.complete(buildMindmapPrompt(context, lang));
  try {
    return tryParse(raw);
  } catch {
    let raw2: string;
    try {
      raw2 = await provider.complete(buildMindmapRepairPrompt(raw, lang));
    } catch {
      throw new VideoSummaryError('LLM_FAILED', '思维导图生成失败');
    }
    try {
      return tryParse(raw2);
    } catch {
      throw new VideoSummaryError('LLM_FAILED', '思维导图生成失败');
    }
  }
}
