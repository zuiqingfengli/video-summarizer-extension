import { describe, it, expect } from 'vitest';
import { createSingleFlight } from '../lib/single-flight';

describe('createSingleFlight', () => {
  it('同 key 并发只执行一次，所有调用共享同一结果', async () => {
    const run = createSingleFlight<string>();
    let calls = 0;
    let release!: (v: number) => void;
    const gate = new Promise<number>(r => { release = r; });
    const fn = () => { calls++; return gate; };
    const p1 = run('k', fn);
    const p2 = run('k', fn);
    release(7);
    expect(await p1).toBe(7);
    expect(await p2).toBe(7);
    expect(calls).toBe(1);
  });
  it('结算后同 key 会重新执行', async () => {
    const run = createSingleFlight<string>();
    let calls = 0;
    const fn = async () => { calls++; return calls; };
    expect(await run('k', fn)).toBe(1);
    expect(await run('k', fn)).toBe(2);
    expect(calls).toBe(2);
  });
  it('不同 key 各自执行', async () => {
    const run = createSingleFlight<string>();
    let calls = 0;
    const fn = async () => { calls++; return calls; };
    await Promise.all([run('a', fn), run('b', fn)]);
    expect(calls).toBe(2);
  });
  it('失败会向上抛且清除 in-flight（后续可重试）', async () => {
    const run = createSingleFlight<string>();
    let calls = 0;
    const bad = async () => { calls++; throw new Error('x'); };
    await expect(run('k', bad)).rejects.toThrow('x');
    const ok = async () => { calls++; return 1; };
    expect(await run('k', ok)).toBe(1);
    expect(calls).toBe(2);
  });
});
