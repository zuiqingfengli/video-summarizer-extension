import { browser } from 'wxt/browser';
import type { ErrorCode, LLMProvider, Prompt } from '../types';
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
    // destroy() 返回 Promise：不 await 时其拒绝会变 unhandled rejection；
    // session 为 null（create 返回 falsy 的边角）也不能让 TypeError 掩盖原错。
    try { await session?.destroy?.(); } catch { /* 销毁失败不影响主结果 */ }
  }
}

// —— worker 侧客户端：按需创建 offscreen document 并中继消息 ——

// 与 offscreen document 通信的信道（注入以便测试；生产实现见 createOffscreenSender）。
// close：best-effort 关闭常驻文档，探测失败 / API 不可用 / 超时复位时用；注入的伪 sender 可不提供。
export type OffscreenSender = ((kind: string, prompt?: unknown) => Promise<any>) & {
  close?: () => Promise<void>;
};

// availability() 返回值中可以继续走 complete 的状态
// （新值 available/downloadable/downloading/unavailable；旧值 readily/after-download/no）
const USABLE_STATUSES = new Set(['available', 'readily', 'downloadable', 'downloading', 'after-download']);

const ERROR_CODES = new Set<ErrorCode>(['NO_CAPTIONS', 'NEED_LOGIN', 'NO_PROVIDER', 'FETCH_FAILED', 'LLM_FAILED']);

export class GeminiNanoProvider implements LLMProvider {
  readonly id = 'nano';
  constructor(private send: OffscreenSender = createOffscreenSender()) {}

  async isAvailable(): Promise<boolean> {
    let usable = false;
    try {
      const res = await this.send('availability');
      usable = USABLE_STATUSES.has(res?.status);
    } catch {
      usable = false; // 无 offscreen 支持 / 通道异常均视为不可用
    }
    if (!usable) {
      // DOM_SCRAPING reason 下文档永久驻留：探测失败 / API 不存在时文档白建 → best-effort 关闭
      try { await this.send.close?.(); } catch { /* best-effort，忽略关闭失败 */ }
    }
    return usable;
  }

  async complete(p: Prompt): Promise<string> {
    let res: any;
    try {
      res = await this.send('complete', { system: p.system, user: p.user });
    } catch (e) {
      if (e instanceof VideoSummaryError) throw e; // sender 已归类（如超时）时不再重复包装
      // 通道层异常（offscreen 创建失败、消息端口关闭等）统一归类 LLM_FAILED
      throw new VideoSummaryError('LLM_FAILED', `Gemini Nano 调用失败: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    if (!res?.ok || typeof res.text !== 'string' || !res.text) {
      // offscreen 侧透传 VideoSummaryError.code；缺失 / 未知码时默认 LLM_FAILED
      const code: ErrorCode = ERROR_CODES.has(res?.code) ? res.code : 'LLM_FAILED';
      throw new VideoSummaryError(code, String(res?.error ?? 'Gemini Nano 调用失败').slice(0, 200));
    }
    return res.text;
  }
}

let creating: Promise<void> | null = null; // 并发调用去重，避免重复 createDocument 报错

export interface OffscreenSenderOptions {
  /** offscreen 侧监听器的 target 过滤值；默认 'nano-offscreen'（本地 ASR 用 'asr-offscreen'） */
  target?: string;
  /** 连接类错误（offscreen 监听器尚未就绪）的重试间隔 ms；默认 [50, 100, 200]，即最多重试 3 次 */
  retryDelays?: number[];
  /** 单次消息超时 ms；Nano 端侧推理 + 模型下载较慢，默认 180_000 */
  timeoutMs?: number;
  /** 超时抛出的错误；默认 Nano 文案，ASR 调用方传自己的 */
  timeoutError?: () => Error;
  /** 关闭 offscreen document（默认 chrome.offscreen.closeDocument）；超时复位 / 探测清理用 */
  closeDocument?: () => Promise<void>;
  /** 底层消息发送（默认 browser.runtime.sendMessage）；测试注入用 */
  sendMessage?: (msg: unknown) => Promise<any>;
}

// runtime.sendMessage 在接收端（offscreen 监听器）未就绪 / 通道关闭时的典型报错文案。
// 「listener indicated...channel closed」= offscreen 文档中途被杀（OOM/空闲回收）——
// 同样属连接类，值得重发（发送方会顺带重建文档）
function isConnectionError(e: unknown): boolean {
  const msg = String((e as Error)?.message ?? e);
  return msg.includes('Receiving end does not exist')
    || msg.includes('Could not establish connection')
    || msg.includes('message channel closed')
    || msg.includes('asynchronous response');
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TIMEOUT = Symbol('nano-send-timeout'); // 与业务拒绝区分，避免误判为可重试的连接错误

// 用 runtime.sendMessage 把请求路由到 offscreen document；不存在时按需创建
export function createOffscreenSender(opts: OffscreenSenderOptions = {}): OffscreenSender {
  const retryDelays = opts.retryDelays ?? [50, 100, 200];
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const closeDocument =
    opts.closeDocument ??
    (async () => {
      const c = (globalThis as any).chrome;
      await c?.offscreen?.closeDocument?.();
    });
  const sendMessage = opts.sendMessage ?? ((msg: unknown) => browser.runtime.sendMessage(msg));

  const ensureDocumentThenSend = async (kind: string, prompt: unknown) => {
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
    return await sendMessage({ target: opts.target ?? 'nano-offscreen', kind, prompt });
  };

  // 单次发送 + 超时兜底：offscreen 内 session.prompt() / LM.create() 可能挂死
  // （API 卡死、模型下载停滞），sendMessage 永远 pending → Promise.race 限时。
  const sendOnce = (kind: string, prompt: unknown) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      ensureDocumentThenSend(kind, prompt),
      new Promise<never>((_r, rej) => { timer = setTimeout(() => rej(TIMEOUT), timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
  };

  const send: OffscreenSender = async (kind, prompt) => {
    // createDocument 在文档创建时即 resolve，但 offscreen 的 module script 还没跑完
    // addListener → 紧跟的 sendMessage 会撞上连接类错误。只重试连接错误，业务错误不重试。
    for (let attempt = 0; ; attempt++) {
      try {
        return await sendOnce(kind, prompt);
      } catch (e) {
        if (e === TIMEOUT) {
          // 超时的文档可能已卡死，best-effort 关闭复位（下次调用按需重建）
          try { await closeDocument(); } catch { /* 复位失败不影响超时错误抛出 */ }
          throw opts.timeoutError?.() ?? new VideoSummaryError('LLM_FAILED', 'Nano 调用超时');
        }
        if (!isConnectionError(e) || attempt >= retryDelays.length) throw e;
        await sleep(retryDelays[attempt]);
      }
    }
  };

  send.close = async () => {
    try { await closeDocument(); } catch { /* best-effort */ }
  };
  return send;
}
