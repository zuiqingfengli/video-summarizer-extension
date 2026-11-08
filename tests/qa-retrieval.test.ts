import { describe, expect, it } from 'vitest';
import { selectQaContext } from '../lib/summarize/qa-prompt';

// 构造带时间戳的字幕行，模拟 formatSegments 的 `[m:ss] 文本` 形态
const line = (i: number, text = '普通内容行') =>
  `[${Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}] ${text}${i}`;

describe('selectQaContext BM25 相关性检索', () => {
  it('长转录中命中稀有专名，不因通用字泛滥而漏掉', () => {
    const lines = Array.from({ length: 200 }, (_, i) => line(i));
    lines[150] = '[2:30] 这里讲了量子纠缠的贝尔不等式';
    const out = selectQaContext(lines.join('\n'), '量子纠缠', 800, '…[省略]');
    expect(out).toContain('量子纠缠');
    expect(out).toContain(lines[0]); // 首行锚点
    expect(out).toContain(lines[199]); // 尾行锚点
  });

  it('命中行保留前后各一行上下文', () => {
    const lines = Array.from({ length: 120 }, (_, i) => line(i));
    lines[60] = '[1:00] 关键结论是收敛速度更快';
    const out = selectQaContext(lines.join('\n'), '收敛速度', 600, '…');
    expect(out).toContain(lines[59]);
    expect(out).toContain(lines[60]);
    expect(out).toContain(lines[61]);
  });

  it('多候选时优先保留相关度更高的一段（预算紧时精度优先）', () => {
    const lines = Array.from({ length: 300 }, (_, i) => line(i));
    // A 区：单次弱命中
    lines[20] = '[0:20] 顺带提到一次迁移学习';
    // B 区：密集强命中
    lines[200] = '[3:20] 迁移学习的核心方法与迁移学习实践';
    lines[201] = '[3:21] 迁移学习的损失设计与迁移学习调参';
    const out = selectQaContext(lines.join('\n'), '迁移学习', 130, '…[省略]');
    expect(out).toContain(lines[200]);
    expect(out).toContain(lines[201]);
    expect(out).not.toContain('顺带'); // 预算不足时弱命中区被舍弃
  });

  it('输出按时间顺序，且长度受预算约束', () => {
    const lines = Array.from({ length: 200 }, (_, i) => line(i));
    lines[10] = '[0:10] 主题甲';
    lines[120] = '[2:00] 主题乙细节';
    const out = selectQaContext(lines.join('\n'), '主题甲 主题乙', 400, '…[省略]');
    const i10 = out.indexOf(lines[10]);
    const i120 = out.indexOf(lines[120]);
    expect(i10).toBeGreaterThanOrEqual(0);
    expect(i120).toBeGreaterThan(i10);
    expect(out.length).toBeLessThan(560);
  });

  it('问题无可分词 / 无命中时退回原截断行为', () => {
    const ctx = Array.from({ length: 30 }, (_, i) => line(i).repeat(40)).join('\n');
    expect(selectQaContext(ctx, '？？？', 300, '…[已截断]').endsWith('…[已截断]')).toBe(true);
    expect(selectQaContext(ctx, 'zzznohit', 300, '…[已截断]').endsWith('…[已截断]')).toBe(true);
  });
});
