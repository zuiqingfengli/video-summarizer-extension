import { describe, it, expect, vi, afterEach } from 'vitest';
import { createProgressSender } from '../lib/progress';

afterEach(() => vi.useRealTimers());

describe('createProgressSender', () => {
  it('小 delta 在时间窗内合并为一条消息', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const { report } = createProgressSender(send);
    report({ stage: 'stream', delta: 'ab' });
    report({ stage: 'stream', delta: 'cd' });
    expect(send).not.toHaveBeenCalled(); // 未 flush 前不发
    vi.advanceTimersByTime(100);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ stage: 'stream', delta: 'abcd' });
  });

  it('buffer 达到阈值立即 flush', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const { report } = createProgressSender(send);
    report({ stage: 'stream', delta: 'x'.repeat(600) });
    expect(send).toHaveBeenCalledTimes(1); // 不等计时器
    expect(send.mock.calls[0][0].delta).toHaveLength(600);
  });

  it('非 stream 阶段先把残 buffer 排空再直发', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const { report } = createProgressSender(send);
    report({ stage: 'stream', delta: 'partial' });
    report({ stage: 'reduce' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toEqual({ stage: 'stream', delta: 'partial' });
    expect(send.mock.calls[1][0]).toEqual({ stage: 'reduce' });
  });

  it('flush() 排空残余 delta，空 buffer 是 no-op', () => {
    const send = vi.fn();
    const { report, flush } = createProgressSender(send);
    flush();
    expect(send).not.toHaveBeenCalled();
    report({ stage: 'stream', delta: 'tail' });
    flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ stage: 'stream', delta: 'tail' });
  });
});
