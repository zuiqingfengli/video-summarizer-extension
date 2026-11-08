// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest';
import { installRouteWatcher } from '../lib/navigation-watch';

const tick = () => new Promise(r => setTimeout(r, 0));

// 可注入的假 window/document：精确控制事件与观察目标，避免依赖 happy-dom 是否实现 Navigation API
function fakeEnv() {
  const listeners: Record<string, Array<() => void>> = {};
  const navL: Record<string, Array<() => void>> = {};
  const win: any = {
    addEventListener: (t: string, f: () => void) => { if (!listeners[t]) listeners[t] = []; listeners[t].push(f); },
    removeEventListener: (t: string, f: () => void) => { listeners[t] = (listeners[t] ?? []).filter(x => x !== f); },
    navigation: {
      addEventListener: (t: string, f: () => void) => { if (!navL[t]) navL[t] = []; navL[t].push(f); },
      removeEventListener: (t: string, f: () => void) => { navL[t] = (navL[t] ?? []).filter(x => x !== f); },
    },
  };
  const doc: any = { querySelector: () => null };
  const fire = (t: string) => { for (const f of listeners[t] ?? []) f(); };
  const fireNav = (t: string) => { for (const f of navL[t] ?? []) f(); };
  return { win, doc, fire, fireNav };
}

describe('installRouteWatcher', () => {
  it('popstate 且 key 变化时触发一次；同 key 不触发', async () => {
    let key = 'v1';
    const onChange = vi.fn();
    const { win, doc, fire } = fakeEnv();
    const off = installRouteWatcher({ getKey: () => key, onChange, win, doc });
    key = 'v2';
    fire('popstate');
    await tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    fire('popstate'); // key 未变
    await tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    off();
  });

  it('document.title 变化经 MutationObserver 触发', async () => {
    document.title = 'A';
    const onChange = vi.fn();
    const off = installRouteWatcher({ getKey: () => document.title, onChange });
    document.title = 'B';
    await new Promise(r => setTimeout(r, 10));
    expect(onChange).toHaveBeenCalledTimes(1);
    off();
  });

  it('Navigation API navigatesuccess 触发', async () => {
    let key = 'k1';
    const onChange = vi.fn();
    const { win, doc, fireNav } = fakeEnv();
    const off = installRouteWatcher({ getKey: () => key, onChange, win, doc });
    key = 'k2';
    fireNav('navigatesuccess');
    await tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    off();
  });

  it('卸载后不再响应 popstate', async () => {
    let key = 'a';
    const onChange = vi.fn();
    const { win, doc, fire } = fakeEnv();
    const off = installRouteWatcher({ getKey: () => key, onChange, win, doc });
    off();
    key = 'b';
    fire('popstate');
    await tick();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('未变化时初始化不触发回调', async () => {
    const onChange = vi.fn();
    const { win, doc } = fakeEnv();
    const off = installRouteWatcher({ getKey: () => 'same', onChange, win, doc });
    await tick();
    expect(onChange).not.toHaveBeenCalled();
    off();
  });
});
