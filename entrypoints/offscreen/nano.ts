import { browser } from 'wxt/browser';
import { nanoAvailability, nanoComplete } from '../../lib/llm/gemini-nano';
import { VideoSummaryError } from '../../lib/types';

// Prompt API 全局名在 Chrome 版本间改过：新名 LanguageModel，旧名 self.ai.languageModel
const LM = () => (globalThis as any).LanguageModel ?? (globalThis as any).ai?.languageModel;

// 错误载荷：VideoSummaryError.code 跨消息边界带回，provider 侧按 code 还原错误类型
const errPayload = (e: unknown) => ({
  ok: false as const,
  error: e instanceof Error ? e.message : String(e),
  ...(e instanceof VideoSummaryError ? { code: e.code } : {}),
});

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
          return sendResponse(errPayload(e));
        }
      }
      return sendResponse({ ok: false, error: 'unknown kind' });
    } catch (e) {
      sendResponse(errPayload(e));
    }
  })();
  return true; // 异步响应
});
