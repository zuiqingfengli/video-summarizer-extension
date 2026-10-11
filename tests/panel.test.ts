// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// happy-dom 冒烟层：面板 DOM 交互与 payload 缓存行为。
// browser 边界整体 mock——sendMessage 按消息类型路由到最小响应，
// i18n 直接回 key（只验证结构，不验证文案）。
vi.mock('wxt/browser', () => ({
  browser: {
    runtime: { sendMessage: vi.fn() },
    i18n: {
      getMessage: (key: string) => key,
      getUILanguage: () => 'zh-CN',
    },
  },
}));

import { browser } from 'wxt/browser';
import { MT } from '../lib/messages';
import { SummaryPanel } from '../lib/panel/panel';
import { ccRow, qaItem, qaSources } from '../lib/panel/list-items';
import type { CaptionTrack } from '../lib/types';

const sendMessage = vi.mocked(browser.runtime.sendMessage);

const PAYLOAD = {
  source: 'youtube',
  videoId: 'v1',
  title: 'Video T',
  segments: [{ start: 0, text: 'hello' }],
} as const;

const TRACKS: CaptionTrack[] = [
  { baseUrl: 'https://a', languageCode: 'en' },
  { baseUrl: 'https://b', languageCode: 'zh', kind: 'asr' },
];

const flush = () => new Promise((r) => setTimeout(r, 0));
const callsOf = (type: string) => sendMessage.mock.calls.filter(([m]) => (m as any)?.type === type);
const shadowOf = (panel: SummaryPanel) => (panel as any).shadow as ShadowRoot;

let panels: SummaryPanel[] = [];
function makePanel(getPayload: any, getTracks?: any) {
  const p = new SummaryPanel(getPayload, getTracks);
  panels.push(p);
  return p;
}

beforeEach(() => {
  sendMessage.mockReset();
  sendMessage.mockImplementation((msg: any) => {
    switch (msg?.type) {
      case MT.GET_SETTINGS:
        return Promise.resolve({ ok: true, settings: {} });
      case MT.SUMMARIZE:
        return Promise.resolve({ ok: true, summary: { tldr: 'tl', keyPoints: [], chapters: [] }, title: 'T' });
      default:
        return Promise.resolve({ ok: true });
    }
  });
});

afterEach(() => {
  for (const p of panels) p.destroy();
  panels = [];
});

describe('SummaryPanel DOM smoke', () => {
  it('mounts a FAB and opens/closes the panel shell', async () => {
    const panel = makePanel(vi.fn().mockResolvedValue(PAYLOAD));
    await flush();
    const sh = shadowOf(panel);
    expect(sh.querySelector('.vs-fab')).toBeTruthy();
    expect(sh.querySelector('.vs-panel')).toBeNull();

    sh.querySelector<HTMLButtonElement>('.vs-fab')!.click();
    expect(sh.querySelector('.vs-panel')).toBeTruthy();

    sh.querySelector<HTMLButtonElement>('.vs-close')!.click();
    expect(sh.querySelector('.vs-panel')).toBeNull();
    expect(sh.querySelector('.vs-fab')).toBeTruthy();
  });

  it('renders the summary view after a SUMMARIZE round-trip', async () => {
    const panel = makePanel(vi.fn().mockResolvedValue(PAYLOAD));
    await flush();
    (panel as any).open();
    await panel.summarize();
    const sv = shadowOf(panel).querySelector('.vs-summary-view')!;
    expect(sv.textContent).toContain('tl');
    expect(callsOf(MT.SUMMARIZE)).toHaveLength(1);
  });
});

describe('SummaryPanel payload cache', () => {
  it('reuses one payload fetch across repeated actions on the same track', async () => {
    const getPayload = vi.fn().mockResolvedValue(PAYLOAD);
    const panel = makePanel(getPayload);
    await flush();
    (panel as any).open();
    await panel.summarize();
    await panel.summarize(true); // regenerate 也不重跑字幕级联——同轨同键
    expect(getPayload).toHaveBeenCalledTimes(1);
    expect(callsOf(MT.SUMMARIZE)).toHaveLength(2);
  });

  it('caches per selected track and passes the track to getPayload', async () => {
    const getPayload = vi.fn().mockResolvedValue(PAYLOAD);
    const panel = makePanel(getPayload, vi.fn().mockResolvedValue(TRACKS));
    await flush();
    (panel as any).open();
    await flush(); // loadTracks 填充下拉（>1 轨才显示）
    const sel = shadowOf(panel).querySelector<HTMLSelectElement>('.vs-track')!;
    expect(sel.hidden).toBe(false);

    await panel.summarize();           // 'auto' 键
    sel.value = '1';
    await panel.summarize(true);       // '1' 键——另起一次
    expect(getPayload).toHaveBeenCalledTimes(2);
    expect(getPayload).toHaveBeenLastCalledWith(TRACKS[1]);
  });

  it('does not permanently cache a rejected payload', async () => {
    const getPayload = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(PAYLOAD);
    const panel = makePanel(getPayload);
    await flush();
    (panel as any).open();
    await panel.summarize(); // 第一次失败，reject 摘键
    await panel.summarize(); // 重试走真实 getPayload
    expect(getPayload).toHaveBeenCalledTimes(2);
  });

  it('sends no SUMMARIZE when getPayload resolves null', async () => {
    const getPayload = vi.fn().mockResolvedValue(null);
    const panel = makePanel(getPayload);
    await flush();
    (panel as any).open();
    await panel.summarize();
    expect(callsOf(MT.SUMMARIZE)).toHaveLength(0);
  });
});

describe('SummaryPanel cross-video isolation', () => {
  // SPA 换视频后旧视频的在飞请求仍会推 PROGRESS——reqId 关联过滤非本请求的流量
  it('drops PROGRESS that does not carry this panel request reqId', async () => {
    let resolveSum!: (v: any) => void;
    sendMessage.mockImplementation((m: any) => {
      if (m?.type === MT.GET_SETTINGS) return Promise.resolve({ ok: true, settings: {} });
      if (m?.type === MT.SUMMARIZE) return new Promise(r => { resolveSum = r; });
      return Promise.resolve({ ok: true });
    });
    const panel = makePanel(vi.fn().mockResolvedValue(PAYLOAD));
    await flush();
    (panel as any).open();
    const pending = panel.summarize();
    await flush();
    const reqId = (callsOf(MT.SUMMARIZE)[0][0] as any).reqId;
    expect(typeof reqId).toBe('string');
    const sv = shadowOf(panel).querySelector('.vs-summary-view')!;
    panel.onProgress({ stage: 'stream', delta: 'OTHER_VIDEO', reqId: 'zzz' });
    panel.onProgress({ stage: 'stream', delta: 'NO_ID' }); // 无 reqId 的也拒收
    expect(sv.textContent).not.toContain('OTHER_VIDEO');
    expect(sv.textContent).not.toContain('NO_ID');
    panel.onProgress({ stage: 'stream', delta: 'MINE', reqId });
    expect(sv.textContent).toContain('MINE');
    resolveSum({ ok: true, summary: { tldr: 'tl', keyPoints: [], chapters: [] } });
    await pending;
  });

  // isCurrent=false 等价于面板归属的页面已换：不发请求、不回写
  it('never issues requests once the page has moved on', async () => {
    const panel = new SummaryPanel(vi.fn().mockResolvedValue(PAYLOAD), undefined, () => false);
    panels.push(panel);
    await flush();
    (panel as any).open();
    await panel.summarize();
    expect(callsOf(MT.SUMMARIZE)).toHaveLength(0);
  });

  // payload 解析期间页面已切走（getPayload 返回后 alive() 才为假）→ 不发起付费调用
  it('aborts the paid call when navigation happened mid-payload', async () => {
    let current = true;
    const panel = new SummaryPanel(
      vi.fn().mockImplementation(async () => { current = false; return PAYLOAD; }),
      undefined,
      () => current,
    );
    panels.push(panel);
    await flush();
    (panel as any).open();
    await panel.summarize();
    expect(callsOf(MT.SUMMARIZE)).toHaveLength(0);
  });
});

describe('panel list-items (untrusted-content safety)', () => {
  it('ccRow assigns text via textContent and seeks on click', () => {
    const onSeek = vi.fn();
    const row = ccRow({ start: 65, duration: 2, text: '<img src=x onerror=alert(1)>' }, onSeek);
    expect(row.innerHTML).not.toContain('<img');
    expect(row.textContent).toContain('<img src=x onerror=alert(1)>');
    row.click();
    expect(onSeek).toHaveBeenCalledWith(65);
  });

  it('qaSources filters non-http(s) URLs and sets safe link attributes', () => {
    const item = document.createElement('div');
    qaSources(item, [
      { title: 'ok', url: 'https://example.com/a' },
      { title: 'bad', url: 'javascript:alert(1)' },
      { title: 'also-bad', url: 'data:text/html,x' },
    ] as any);
    const links = item.querySelectorAll('a');
    expect(links).toHaveLength(1);
    expect(links[0].href).toContain('https://example.com/a');
    expect(links[0].target).toBe('_blank');
    expect(links[0].rel).toContain('noopener');
  });

  it('qaItem renders question/answer text safely with optional sources', () => {
    const item = qaItem('<b>q</b>', 'a <script>x</script>', [{ title: 's', url: 'https://x.com', snippet: '' }]);
    expect(item.innerHTML).not.toContain('<script>');
    expect(item.querySelector('.vs-qa-q')!.textContent).toBe('<b>q</b>');
    expect(item.querySelectorAll('.vs-qa-src a')).toHaveLength(1);
  });
});
