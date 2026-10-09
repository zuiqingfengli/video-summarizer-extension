import { describe, expect, it } from 'vitest';
import { DIAG_KEY, clearDiag, loadDiag, recordOutcome } from '../lib/diagnostics';
import { fakeStorage } from './fakes';

describe('diagnostics', () => {
  it('初始为空', async () => {
    const d = await loadDiag(fakeStorage());
    expect(d).toEqual({ counters: {}, recent: [] });
  });

  it('成败各自累计到路径计数', async () => {
    const s = fakeStorage();
    await recordOutcome(s, 'sum.youtube', true);
    await recordOutcome(s, 'sum.youtube', true);
    await recordOutcome(s, 'sum.youtube', false, { code: 'LLM_FAILED', message: 'LLM 请求失败 401' });
    await recordOutcome(s, 'tr.bilibili', false, { code: 'NO_CAPTIONS', message: '没有字幕' });
    const d = await loadDiag(s);
    expect(d.counters['sum.youtube']).toEqual({ ok: 2, fail: 1 });
    expect(d.counters['tr.bilibili']).toEqual({ ok: 0, fail: 1 });
    expect(d.recent).toHaveLength(2);
    // 新在前
    expect(d.recent[0].path).toBe('tr.bilibili');
    expect(d.recent[0].code).toBe('NO_CAPTIONS');
    expect(d.recent[1].msg).toBe('LLM 请求失败 401');
  });

  it('成功不污染最近失败列表', async () => {
    const s = fakeStorage();
    await recordOutcome(s, 'share', true);
    const d = await loadDiag(s);
    expect(d.recent).toHaveLength(0);
  });

  it('recent 封顶 30 条且丢弃最旧', async () => {
    const s = fakeStorage();
    for (let i = 0; i < 35; i++) {
      await recordOutcome(s, 'sum.youtube', false, { message: `e${i}` });
    }
    const d = await loadDiag(s);
    expect(d.recent).toHaveLength(30);
    expect(d.recent[0].msg).toBe('e34');
    expect(d.recent.at(-1)?.msg).toBe('e5');
    expect(d.counters['sum.youtube'].fail).toBe(35);
  });

  it('超长 message 截断', async () => {
    const s = fakeStorage();
    await recordOutcome(s, 'ask.youtube', false, { message: 'x'.repeat(300) });
    const d = await loadDiag(s);
    expect(d.recent[0].msg.length).toBe(160);
  });

  it('存储损坏回空不抛错', async () => {
    const s = fakeStorage();
    s._data[DIAG_KEY] = 'not-an-object';
    const d = await loadDiag(s);
    expect(d.recent).toEqual([]);
    // 恢复后仍能写
    await recordOutcome(s, 'mm.bilibili', true);
    expect((await loadDiag(s)).counters['mm.bilibili'].ok).toBe(1);
  });

  it('存储写失败被吞掉不抛错', async () => {
    const s = fakeStorage();
    s.set = async () => { throw new Error('quota exceeded'); };
    await expect(recordOutcome(s, 'sum.youtube', true)).resolves.toBeUndefined();
  });

  it('clearDiag 清空', async () => {
    const s = fakeStorage();
    await recordOutcome(s, 'share', false, { message: 'm' });
    await clearDiag(s);
    expect(await loadDiag(s)).toEqual({ counters: {}, recent: [] });
  });
});
