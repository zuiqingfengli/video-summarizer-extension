import { browser } from 'wxt/browser';
import { nanoAvailability, nanoComplete, nanoStream } from '../../lib/llm/gemini-nano';
import { VideoSummaryError } from '../../lib/types';
import { NANO_STREAM_PORT, NANO_TARGET, type NanoMessage, type NanoStreamEvent, type NanoStreamRequest } from '../../lib/messages';

// Prompt API 全局名在 Chrome 版本间改过：新名 LanguageModel，旧名 self.ai.languageModel
const LM = () => (globalThis as any).LanguageModel ?? (globalThis as any).ai?.languageModel;

// 错误载荷：VideoSummaryError.code 跨消息边界带回，provider 侧按 code 还原错误类型
const errPayload = (e: unknown) => ({
  ok: false as const,
  error: e instanceof Error ? e.message : String(e),
  ...(e instanceof VideoSummaryError ? { code: e.code } : {}),
});

browser.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
  const m = msg as NanoMessage | undefined;
  // 非本组件消息不同步返回 true、也不响应——避免抢占发给其它上下文的响应。
  // polyfill 类型要求监听器一致返回 true，这里实际想返回 undefined，故用 never 收窄。
  if (m?.target !== NANO_TARGET) return undefined as never;
  (async () => {
    try {
      if (m.kind === 'availability') {
        return sendResponse({ status: await nanoAvailability(LM()) });
      }
      if (m.kind === 'complete') {
        try {
          const { system = '', user = '' } = m.prompt ?? {};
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

// 流式通道：sendMessage 单次响应回不了增量，走 connect 长连接。
// 一帧 result 结束；port 中途断开时 emit 抛错使 nanoStream 提前终止生成
browser.runtime.onConnect.addListener((port) => {
  if (port.name !== NANO_STREAM_PORT) return;
  port.onMessage.addListener((msg: unknown) => {
    const m = msg as NanoStreamRequest | undefined;
    if (m?.target !== NANO_TARGET || m.kind !== 'stream') return;
    const emit = (ev: NanoStreamEvent) => {
      try { port.postMessage(ev); }
      catch { throw new Error('nano stream port closed'); }
    };
    void (async () => {
      const { system = '', user = '' } = m.prompt ?? {};
      try {
        const text = await nanoStream(LM(), { system, user }, (delta) => emit({ type: 'delta', delta }));
        emit({ type: 'result', res: { ok: true, text } });
      } catch (e) {
        try { port.postMessage({ type: 'result', res: errPayload(e) } satisfies NanoStreamEvent); }
        catch { /* 对端已断——结果无处可送，放弃 */ }
      }
    })();
  });
});
