// 问答回答以纯文本（pre-wrap）展示，这里做展示层清理，避免 ** / * / # 等 Markdown
// 标记原样出现（P2 明确不引 Markdown 库）。只清标记、保留内容与行结构。
export function plainizeMarkdown(md: string): string {
  if (!md) return md;
  let s = md.replace(/\r\n/g, '\n');
  s = s.replace(/```[^\n]*\n?/g, ''); // 代码围栏行
  s = s.replace(/`([^`]*)`/g, '$1'); // 行内代码
  s = s.replace(/\*\*([^*\n]+?)\s*\*\*/g, '$1'); // **粗体**（吞掉闭合前的空格）
  s = s.replace(/__([^_\n]+?)\s*__/g, '$1'); // __粗体__
  s = s.replace(/^[ \t]*#{1,6}[ \t]+/gm, ''); // 标题
  s = s.replace(/^([ \t]*)[*+-][ \t]+/gm, '$1• '); // 列表符号 → 圆点
  s = s.replace(/^[ \t]*>[ \t]?/gm, ''); // 引用
  return s;
}
