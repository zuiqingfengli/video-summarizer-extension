// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 面板无障碍（a11y）层：dialog/tablist 语义、键盘导航、aria-live 提示。
vi.mock('wxt/browser', () => ({
  browser: {
    runtime: { sendMessage: vi.fn() },
    i18n: { getMessage: (k: string) => k, getUILanguage: () => 'zh-CN' },
  },
}));

import { browser } from 'wxt/browser';
import { MT } from '../lib/messages';
import { SummaryPanel } from '../lib/panel/panel';

const sendMessage = vi.mocked(browser.runtime.sendMessage);
const PAYLOAD = { source: 'youtube', videoId: 'v1', title: 'T', segments: [{ start: 0, text: 'hello' }] } as const;
const flush = () => new Promise((r) => setTimeout(r, 0));
const shadowOf = (p: SummaryPanel) => (p as any).shadow as ShadowRoot;

let panels: SummaryPanel[] = [];
function makePanel() {
  const p = new SummaryPanel(vi.fn().mockResolvedValue(PAYLOAD));
  panels.push(p);
  return p;
}

beforeEach(() => {
  sendMessage.mockReset();
  sendMessage.mockImplementation((m: any) => {
    if (m?.type === MT.GET_SETTINGS) return Promise.resolve({ ok: true, settings: {} });
    return Promise.resolve({ ok: true });
  });
});

afterEach(() => {
  for (const p of panels) p.destroy();
  panels = [];
});

describe('SummaryPanel 无障碍', () => {
  it('面板容器暴露 dialog 语义', async () => {
    const panel = makePanel();
    await flush();
    (panel as any).open();
    const p = shadowOf(panel).querySelector('.vs-panel')!;
    expect(p.getAttribute('role')).toBe('dialog');
    expect(p.getAttribute('aria-modal')).toBe('false');
    expect(p.getAttribute('aria-label')).toBeTruthy();
  });

  it('标签栏为 tablist，标签为 tab 且 aria-selected 同步', async () => {
    const panel = makePanel();
    await flush();
    (panel as any).open();
    const sh = shadowOf(panel);
    expect(sh.querySelector('.vs-tabs')!.getAttribute('role')).toBe('tablist');
    const tabs = Array.from(sh.querySelectorAll<HTMLElement>('.vs-tab'));
    expect(tabs.every((t) => t.getAttribute('role') === 'tab')).toBe(true);
    const summary = tabs.find((t) => t.dataset.tab === 'summary')!;
    const qa = tabs.find((t) => t.dataset.tab === 'qa')!;
    expect(summary.getAttribute('aria-selected')).toBe('true');
    expect(qa.getAttribute('aria-selected')).toBe('false');
    (panel as any).switchTab('qa');
    expect(qa.getAttribute('aria-selected')).toBe('true');
    expect(summary.getAttribute('aria-selected')).toBe('false');
  });

  it('左右箭头在标签间移动并选中', async () => {
    const panel = makePanel();
    await flush();
    (panel as any).open();
    const sh = shadowOf(panel);
    const summary = sh.querySelector<HTMLElement>('.vs-tab[data-tab="summary"]')!;
    summary.focus();
    summary.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    const mm = sh.querySelector<HTMLElement>('.vs-tab[data-tab="mm"]')!;
    expect(mm.getAttribute('aria-selected')).toBe('true');
  });

  it('左右箭头被面板处理后不冒泡到页面（否则 B站/YouTube 视频会跟着快进/快退）', async () => {
    const panel = makePanel();
    await flush();
    (panel as any).open();
    const sh = shadowOf(panel);
    const summary = sh.querySelector<HTMLElement>('.vs-tab[data-tab="summary"]')!;
    const pageKeydown = vi.fn();
    document.addEventListener('keydown', pageKeydown);
    try {
      const ev = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true, cancelable: true });
      summary.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true); // 浏览器默认行为也已被拦
    } finally {
      document.removeEventListener('keydown', pageKeydown);
    }
    expect(pageKeydown).not.toHaveBeenCalled(); // 关键：不能再把方向键传给页面
  });

  it('打开面板不自动抢焦点（方向键仍先归视频），点击面板后焦点才进标签栏', async () => {
    const panel = makePanel();
    await flush();
    (panel as any).open();
    const sh = shadowOf(panel);
    const summary = sh.querySelector<HTMLElement>('.vs-tab[data-tab="summary"]')!;
    expect(sh.activeElement ?? null).toBeNull(); // 未被自动 focus
    // 没点过插件：页面派发的方向键不会切标签
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(summary.getAttribute('aria-selected')).toBe('true');
    // 点击面板 → 焦点落到当前标签 → 方向键归插件
    sh.querySelector('.vs-panel')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(sh.activeElement).toBe(summary);
    summary.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(sh.querySelector('.vs-tab[data-tab="mm"]')!.getAttribute('aria-selected')).toBe('true');
  });

  it('Escape 关闭面板并回到 FAB', async () => {
    const panel = makePanel();
    await flush();
    (panel as any).open();
    const sh = shadowOf(panel);
    sh.querySelector('.vs-panel')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(sh.querySelector('.vs-panel')).toBeNull();
    expect(sh.querySelector('.vs-fab')).toBeTruthy();
  });

  it('FAB 与图标按钮都带 aria-label', async () => {
    const panel = makePanel();
    await flush();
    const sh = shadowOf(panel);
    expect(sh.querySelector('.vs-fab')!.getAttribute('aria-label')).toBeTruthy();
    (panel as any).open();
    expect(sh.querySelector('.vs-close')!.getAttribute('aria-label')).toBeTruthy();
    expect(sh.querySelector('.vs-settings')!.getAttribute('aria-label')).toBeTruthy();
  });

  it('提示区为 role=status / aria-live=polite', async () => {
    const panel = makePanel();
    await flush();
    (panel as any).open();
    (panel as any).showNotice('hi');
    const n = shadowOf(panel).querySelector('.vs-notice')!;
    expect(n.getAttribute('role')).toBe('status');
    expect(n.getAttribute('aria-live')).toBe('polite');
  });
});
