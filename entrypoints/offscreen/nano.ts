import { browser } from 'wxt/browser';
import { nanoAvailability, nanoComplete } from '../../lib/llm/gemini-nano';

// Prompt API 全局名在 Chrome 版本间改过：新名 LanguageModel，旧名 self.ai.languageModel
const LM = () => (globalThis as any).LanguageModel ?? (globalThis as any).ai?.languageModel;

browser.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
  // 非本组件消息不同步返回 true、也不响应——避免抢占发给其它上下文的响应。
  // polyfill 类型要求监听器一致返回 true，这里实际想返回 undefined，故用 never 收窄。
  if (msg?.target !== 'nano-offscreen') return undefined as never;
  (async () => {
    try {
      if (msg.kind === 'availability') {
        return sendResponse({ status: await nanoAvailability(LM()) });
      }
      if (msg.kind === 'complete') {
        try {
          const { system = '', user = '' } = msg.prompt ?? {};
          return sendResponse({ ok: true, text: await nanoComplete(LM(), { system, user }) });
        } catch (e) {
          return sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
      return sendResponse({ ok: false, error: 'unknown kind' });
    } catch (e) {
      sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  })();
  return true; // 异步响应
});
