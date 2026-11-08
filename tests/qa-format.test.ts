import { describe, it, expect } from 'vitest';
import { plainizeMarkdown } from '../lib/text-format';
import { buildQaPrompt } from '../lib/summarize/qa-prompt';

describe('plainizeMarkdown 纯文本化', () => {
  it('去粗体标记', () => {
    expect(plainizeMarkdown('**没有**提到关于2018年')).toBe('没有提到关于2018年');
  });
  it('去编号里的粗体', () => {
    expect(plainizeMarkdown('1. **要点**：内容')).toBe('1. 要点：内容');
  });
  it('列表星号变圆点（含缩进）', () => {
    expect(plainizeMarkdown('* 子项')).toBe('• 子项');
    expect(plainizeMarkdown('   * 缩进子项')).toBe('   • 缩进子项');
  });
  it('去标题、引用、行内代码', () => {
    expect(plainizeMarkdown('### 标题')).toBe('标题');
    expect(plainizeMarkdown('> 引用')).toBe('引用');
    expect(plainizeMarkdown('用 `code` 表示')).toBe('用 code 表示');
  });
  it('纯文本不变', () => {
    expect(plainizeMarkdown('普通一句话，没有标记。')).toBe('普通一句话，没有标记。');
  });
  it('真实回答样本：末尾带空格/全角冒号/嵌套的粗体都要去干净', () => {
    expect(plainizeMarkdown('**总结： **\n正文')).toBe('总结：\n正文');
    expect(plainizeMarkdown('**信心宣言**：他相信')).toBe('信心宣言：他相信');
    expect(plainizeMarkdown('* **背景： ** Tim 提出')).toBe('• 背景： Tim 提出');
    expect(
      plainizeMarkdown('**1. 关于“对赌”逻辑（实质是投入产出比 ROI 的赌注）： **'),
    ).toBe('1. 关于“对赌”逻辑（实质是投入产出比 ROI 的赌注）：');
    expect(plainizeMarkdown('我的 **ROI 始终是能正的**。')).toBe('我的 ROI 始终是能正的。');
    expect(plainizeMarkdown('**“我赌的是我的内容**，只要裂变')).toBe('“我赌的是我的内容，只要裂变');
  });
  it('空串安全', () => {
    expect(plainizeMarkdown('')).toBe('');
  });
});

describe('buildQaPrompt 注入标题与纯文本约束', () => {
  it('有标题时注入视频标题并要求纯文本/不臆测人名', () => {
    const p = buildQaPrompt('ctx', 'q', 'zh', { title: 'TIM×罗永浩' });
    expect(p.user).toContain('视频标题：TIM×罗永浩');
    expect(p.system).toContain('纯文本');
    expect(p.system).toContain('说话人');
  });
  it('无标题时不注入标题块', () => {
    const p = buildQaPrompt('ctx', 'q', 'zh');
    expect(p.user).not.toContain('视频标题');
  });
  it('英文同样带标题与纯文本约束', () => {
    const p = buildQaPrompt('ctx', 'q', 'en', { title: 'T' });
    expect(p.user).toContain('Video title: T');
    expect(p.system.toLowerCase()).toContain('plain text');
  });
});
