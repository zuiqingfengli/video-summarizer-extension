import { describe, it, expect } from 'vitest';
import {
  dayKey, estimateTokens, applyUsage, decodeUsage, loadUsage, recordUsage, usageTotals, usageToCsv, USAGE_KEY,
} from '../lib/usage';
import { fakeStorage } from './fakes';

describe('dayKey', () => {
  it('formats local YYYY-MM-DD and groups same day', () => {
    const a = new Date(2026, 0, 5, 1, 2, 3).getTime();
    const b = new Date(2026, 0, 5, 23, 59, 59).getTime();
    expect(dayKey(a)).toBe('2026-01-05');
    expect(dayKey(a)).toBe(dayKey(b));
  });
});

describe('estimateTokens', () => {
  it('CJK ~1/token, latin ~4 chars/token', () => {
    expect(estimateTokens('你好世界')).toBe(4);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('a b c d')).toBe(2); // 7 chars -> ceil(7/4)
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('你好abc')).toBe(3); // 2 + 3/4 -> 3
  });
});

describe('applyUsage', () => {
  it('aggregates events by day and kind', () => {
    const t = new Date(2026, 0, 5, 10).getTime();
    let s = applyUsage(null, { at: t, kind: 'summarize', source: 'youtube', provider: 'byok', inChars: 100, outChars: 50, estTokens: 40 });
    s = applyUsage(s, { at: t, kind: 'ask', source: 'youtube', provider: 'byok', inChars: 20, outChars: 10, estTokens: 8 });
    const d = s.days['2026-01-05'];
    expect(d.count.summarize).toBe(1);
    expect(d.count.ask).toBe(1);
    expect(d.inChars).toBe(120);
    expect(d.estTokens).toBe(48);
  });

  it('prunes to maxDays keeping newest', () => {
    const state = {
      version: 1 as const,
      days: {
        '2026-01-01': { count: { summarize: 1, mindmap: 0, ask: 0, share: 0 }, inChars: 0, outChars: 0, estTokens: 0 },
        '2026-01-02': { count: { summarize: 1, mindmap: 0, ask: 0, share: 0 }, inChars: 0, outChars: 0, estTokens: 0 },
        '2026-01-03': { count: { summarize: 1, mindmap: 0, ask: 0, share: 0 }, inChars: 0, outChars: 0, estTokens: 0 },
      },
    };
    const ev = { at: new Date(2026, 0, 4, 12).getTime(), kind: 'ask' as const, source: 'bilibili' as const, provider: 'byok', inChars: 1, outChars: 1, estTokens: 1 };
    const s = applyUsage(state, ev, 3);
    expect(Object.keys(s.days).sort()).toEqual(['2026-01-02', '2026-01-03', '2026-01-04']);
  });
});

describe('decodeUsage', () => {
  it('corrupt/absent -> empty state', () => {
    expect(decodeUsage(undefined).days).toEqual({});
    expect(decodeUsage({ version: 2 }).days).toEqual({});
    expect(decodeUsage({ version: 1, days: { '2026-01-01': {} } }).days).toHaveProperty('2026-01-01');
  });
});

describe('recordUsage / loadUsage', () => {
  it('round-trips through storage (safeSet)', async () => {
    const store = fakeStorage();
    await recordUsage(store, { at: Date.now(), kind: 'mindmap', source: 'youtube', provider: 'nano', inChars: 10, outChars: 5, estTokens: 3 });
    const st = await loadUsage(store);
    expect(st.version).toBe(1);
    expect(Object.values(st.days)[0].count.mindmap).toBe(1);
    expect(store._data[USAGE_KEY]).toBeTruthy();
  });
});

describe('usageTotals', () => {
  it('sums by kind and filters sinceDays', () => {
    const now = new Date(2026, 0, 10, 12).getTime();
    const state = {
      version: 1 as const,
      days: {
        [dayKey(now)]: { count: { summarize: 2, mindmap: 0, ask: 1, share: 0 }, inChars: 10, outChars: 5, estTokens: 7 },
        [dayKey(now - 86_400_000)]: { count: { summarize: 1, mindmap: 1, ask: 0, share: 0 }, inChars: 3, outChars: 2, estTokens: 2 },
        [dayKey(now - 10 * 86_400_000)]: { count: { summarize: 5, mindmap: 0, ask: 0, share: 0 }, inChars: 99, outChars: 99, estTokens: 99 },
      },
    };
    expect(usageTotals(state, 1, now).calls).toBe(3);
    expect(usageTotals(state, 1, now).byKind.summarize).toBe(2);
    const week = usageTotals(state, 7, now);
    expect(week.calls).toBe(5);
    expect(week.estTokens).toBe(9);
    expect(usageTotals(state, undefined, now).calls).toBe(10);
  });
});

describe('usageToCsv', () => {
  it('empty -> header only', () => {
    expect(usageToCsv({ version: 1, days: {} })).toBe('date,calls,inChars,outChars,estTokens');
  });

  it('rows sorted by date, calls summed across kinds', () => {
    const st = {
      version: 1 as const,
      days: {
        '2026-01-02': { count: { summarize: 1, mindmap: 0, ask: 1, share: 0 }, inChars: 20, outChars: 10, estTokens: 8 },
        '2026-01-01': { count: { summarize: 2, mindmap: 0, ask: 0, share: 0 }, inChars: 5, outChars: 5, estTokens: 3 },
      },
    };
    const lines = usageToCsv(st).split('\n');
    expect(lines[0]).toBe('date,calls,inChars,outChars,estTokens');
    expect(lines[1]).toBe('2026-01-01,2,5,5,3');
    expect(lines[2]).toBe('2026-01-02,2,20,10,8');
  });
});
