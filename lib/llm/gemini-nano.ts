import { browser } from 'wxt/browser';
import type { LLMProvider, Prompt } from '../types';
import { VideoSummaryError } from '../types';

// —— 纯逻辑（offscreen document 内执行；注入 LM 便于测试）——
// Chrome 内置 Gemini Nano（Prompt API）在 service worker 中可用性不确定，
// 统一在 offscreen document（entrypoints/offscreen/nano.ts）中运行，worker 侧只做消息中继。

// Prompt API 在 Chrome 版本间改过名：
//   新：LanguageModel.availability() → 状态字符串；create({ initialPrompts })
//   旧：self.ai.languageModel.capabilities() → { available }；create({ systemPrompt })
export async function nanoAvailability(LM: any): Promise<string> {
  try {
    const r = await (LM?.availability ? LM.availability() : LM?.capabilities?.());
    const v = typeof r === 'string' ? r : r?.available;
    return typeof v === 'string' ? v : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function nanoComplete(LM: any, { system, user }: Prompt): Promise<string> {
  if (!LM?.create) throw new VideoSummaryError('LLM_FAILED', 'Gemini Nano 不可用');
  // 有 availability() 的是新 API（initialPrompts）；否则按旧 API 传 systemPrompt
  const opts = LM.availability
    ? { initialPrompts: [{ role: 'system', content: system }] }
    : { systemPrompt: system };
  const session = await LM.create(opts);
  try {
    return await session.prompt(user);
  } finally {
    session.destroy?.();
  }
}

// —— worker 侧客户端：按需创建 offscreen document 并中继消息 ——

// 与 offscreen document 通信的信道（注入以便测试；生产实现见 createOffscreenSender）
export type OffscreenSender = (kind: string, prompt?: unknown) => Promise<any>;

// availability() 返回值中可以继续走 complete 的状态
// （新值 available/downloadable/downloading/unavailable；旧值 readily/after-download/no）
const USABLE_STATUSES = new Set(['available', 'readily', 'downloadable', 'downloading', 'after-download']);

export class GeminiNanoProvider implements LLMProvider {
  readonly id = 'nano';
  constructor(private send: OffscreenSender = createOffscreenSender()) {}

  async isAvailable(): Promise<boolean> {
    try {
      const res = await this.send('availability');
      return USABLE_STATUSES.has(res?.status);
    } catch {
      return false; // 无 offscreen 支持 / 通道异常均视为不可用
    }
  }

  async complete(p: Prompt): Promise<string> {
    let res: any;
    try {
      res = await this.send('complete', { system: p.system, user: p.user });
    } catch (e) {
      // 通道层异常（offscreen 创建失败、消息端口关闭等）统一归类 LLM_FAILED
      throw new VideoSummaryError('LLM_FAILED', `Gemini Nano 调用失败: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    if (!res?.ok || typeof res.text !== 'string' || !res.text) {
      throw new VideoSummaryError('LLM_FAILED', res?.error ?? 'Gemini Nano 调用失败');
    }
    return res.text;
  }
}

let creating: Promise<void> | null = null; // 并发调用去重，避免重复 createDocument 报错

// 用 runtime.sendMessage 把请求路由到 offscreen document；不存在时按需创建
export function createOffscreenSender(): OffscreenSender {
  return async (kind, prompt) => {
    const chromeAny = (globalThis as any).chrome;
    if (chromeAny?.offscreen?.createDocument) {
      try {
        const has = await chromeAny.offscreen.hasDocument?.();
        if (!has) {
          creating ??= chromeAny.offscreen.createDocument({
            // WXT 把 offscreen/index.html 构建为扩展根目录的 offscreen.html；
            // wxt/browser 类型里 runtime.getURL 被 Omit 掉了，走 chrome 全局取绝对 URL
            url: chromeAny.runtime?.getURL?.('offscreen.html') ?? 'offscreen.html',
            // Reason 枚举无 AI 专用值；DOM_SCRAPING 是「需要 DOM/window 上下文」的通用理由，
            // 且非 AUDIO_PLAYBACK 的 reason 不影响文档生命周期。
            reasons: ['DOM_SCRAPING'],
            justification: 'Run Gemini Nano on-device summarization (Prompt API requires a window context).',
          }).finally(() => { creating = null; });
          await creating;
        }
      } catch {
        // hasDocument 不存在 / createDocument 竞争或重复创建：忽略，继续发消息，
        // 若文档确实不存在，sendMessage 会自行报错并由调用方归类。
      }
    }
    return await browser.runtime.sendMessage({ target: 'nano-offscreen', kind, prompt });
  };
}
