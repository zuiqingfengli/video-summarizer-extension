import type { LLMProvider, Prompt } from '../types';
import { VideoSummaryError } from '../types';
import { retryAfterMs, sleep } from '../http';

// 单次补全的输出 token 上限：防止模型跑偏/无限输出造成无界延迟与费用。
// 8192 对总结（要点+章节 JSON）、思维导图、问答回答均足够；可由 cfg.maxTokens 覆盖。
export const DEFAULT_MAX_TOKENS = 8192;

// 兼容 OpenAI /chat/completions 协议的 BYOK provider（DeepSeek、OpenAI、各类网关等）
export class OpenAICompatProvider implements LLMProvider {
  readonly id = 'byok';
  constructor(
    private cfg: { endpoint: string; apiKey: string; model: string; maxTokens?: number },
    private fetcher: typeof fetch = fetch,
  ) {}

  async isAvailable() {
    return !!(this.cfg.endpoint && this.cfg.apiKey && this.cfg.model);
  }

  private buildBody(system: string, user: string, stream: boolean) {
    return JSON.stringify({
      model: this.cfg.model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature: 0.3, stream,
      max_tokens: this.cfg.maxTokens ?? DEFAULT_MAX_TOKENS,
    });
  }
  private async post(url: string, system: string, user: string, stream: boolean, timeout: number): Promise<Response> {
    // 429 限流 + 502/503/504 网关过载（如免费网关「请求队列已满」）都至多退避两轮：
    // 这类是瞬时故障，直接抛错会让一次普通总结无谓失败。
    for (let rlRetries = 0; ; rlRetries++) {
      try {
        // 必须取出再裸调：this.fetcher() 会让 this=provider 实例，
        // 原生 fetch 要求 this 是 WorkerGlobalScope/Window，否则抛 Illegal invocation
        const fetcher = this.fetcher;
        const res = await fetcher(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
          body: this.buildBody(system, user, stream),
          signal: AbortSignal.timeout(timeout), // Chrome 103+；超时抛 AbortError，落入下方 catch 归一化为 LLM_FAILED
        });
        const transient = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
        if (transient && rlRetries < 2) {
          const raRaw = res.headers?.get?.('retry-after');
          const ra = raRaw == null ? Number.NaN : Number(raRaw);
          // 429 优先尊重 Retry-After；5xx 无 Retry-After 时用短退避（队列满通常很快恢复）
          const delay = res.status === 429
            ? retryAfterMs(res, rlRetries)
            : (Number.isFinite(ra) ? Math.max(0, ra * 1000) : Math.min(300 * 2 ** rlRetries, 2000));
          await sleep(delay);
          continue;
        }
        return res;
      } catch (e) {
        if (e instanceof VideoSummaryError) throw e; // 注入的 fetcher 已归类时不再重复包装
        const msg = String((e as Error)?.message ?? e);
        const name = (e as { name?: string })?.name;
        // 超时（AbortSignal.timeout → TimeoutError / 'signal timed out'）单独给可行动提示
        if (name === 'TimeoutError' || name === 'AbortError' || /timed out|timeout|abort/i.test(msg)) {
          throw new VideoSummaryError('LLM_FAILED', 'LLM 请求超时——模型或端点响应过慢，请稍后重试或更换更快的模型');
        }
        // 网络层异常（断网、CORS、DNS）统一归类 LLM_FAILED，避免被上层兜底成 FETCH_FAILED
        throw new VideoSummaryError('LLM_FAILED', `LLM 网络请求失败: ${msg.slice(0, 200)}`);
      }
    }
  }
  private async checkOk(res: Response) {
    if (res.ok) return;
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch { /* 读取错误体失败时不影响主错误 */ }
    const s = res.status;
    const clean = detail.replace(/\s+/g, ' ').slice(0, 120);
    // 上游过载/队列满：给「繁忙，请稍后重试」而非把服务端 JSON 原样抛给用户
    if (s === 502 || s === 503 || s === 504 || /queue is full|service.?unavailable|overload|too many requests|繁忙|队列已满|过载/i.test(detail)) {
      throw new VideoSummaryError('LLM_FAILED', `模型服务繁忙（请求队列已满或网关过载），请稍后重试或更换模型/端点（HTTP ${s}）`);
    }
    if (s === 429) throw new VideoSummaryError('LLM_FAILED', `请求过于频繁（限流），请稍后重试（HTTP 429）`);
    if (s === 401 || s === 403) throw new VideoSummaryError('LLM_FAILED', `密钥无效或无权限，请在设置页检查 API Key（HTTP ${s}）`);
    if (s === 402 || /balance|insufficient_quota|余额|欠费/i.test(detail)) throw new VideoSummaryError('LLM_FAILED', `账户余额不足，请充值或更换模型（HTTP ${s}）`);
    if (s === 404) throw new VideoSummaryError('LLM_FAILED', '端点地址或模型不存在（HTTP 404）——检查地址是否以 /v1 结尾、模型名是否正确');
    throw new VideoSummaryError('LLM_FAILED', `LLM 请求失败（HTTP ${s}）${clean ? `：${clean}` : ''}`);
  }

  async complete({ system, user }: Prompt): Promise<string> {
    const url = `${this.cfg.endpoint.replace(/\/+$/, '')}/chat/completions`;
    const res = await this.post(url, system, user, false, 60_000);
    await this.checkOk(res);
    let j: any;
    try {
      j = await res.json();
    } catch {
      throw new VideoSummaryError('LLM_FAILED', 'LLM 响应解析失败');
    }
    const text = j?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text) throw new VideoSummaryError('LLM_FAILED', '模型返回为空');
    return text;
  }

  // SSE 流式：逐事件解析 choices[0].delta.content，边收边 onDelta，返回拼好的全文
  async stream({ system, user }: Prompt, onDelta: (text: string) => void): Promise<string> {
    const url = `${this.cfg.endpoint.replace(/\/+$/, '')}/chat/completions`;
    const res = await this.post(url, system, user, true, 300_000); // 流式首字节后逐帧来，给足全程超时
    await this.checkOk(res);
    if (!res.body) throw new VideoSummaryError('LLM_FAILED', '流式响应无 body');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '', out = '';
    const eatEvent = (ev: string) => {
      for (const line of ev.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        try {
          const delta = JSON.parse(d)?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) { out += delta; onDelta(delta); }
        } catch { /* 网关可能截半 JSON，跳过该事件 */ }
      }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        // SSE 事件以空行分隔；兼容 \n\n 与 \r\n\r\n（部分网关/代理会发 CRLF，
        // 只认 \n\n 时事件永不切分、流式假死）。data: 行聚合增量内容，
        // [DONE] 或半行 JSON 容错跳过
        for (;;) {
          const m = /\r?\n\r?\n/.exec(buf);
          if (!m) break;
          const ev = buf.slice(0, m.index); buf = buf.slice(m.index + m[0].length);
          eatEvent(ev);
        }
      }
      eatEvent(buf); // 流尾可能留有未以空行结尾的尾事件，兜底解析
    } catch (e) {
      if (e instanceof VideoSummaryError) throw e;
      throw new VideoSummaryError('LLM_FAILED', `流式读取中断: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    if (!out) throw new VideoSummaryError('LLM_FAILED', '模型返回为空');
    return out;
  }
}

// 设置页「测试连接」：发一个极小的 chat/completions（"ping"→1 token）。
// 200 = 端点/密钥/模型三件套全通（内容无关紧要）；状态码分类成可行动结论，
// 与 ASR 测试同一套口径
export async function testChatEndpoint(
  cfg: { endpoint: string; apiKey: string; model: string },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const url = `${String(cfg.endpoint ?? '').replace(/\/+$/, '')}/chat/completions`;
  const host = (() => { try { return new URL(url).host; } catch { return ''; } })();
  if (!host) throw new Error('端点地址无效');
  let res: Response;
  try {
    res = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model, temperature: 0, max_tokens: 1, stream: false,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new Error(`无法连接 ${host}（${String((e as Error)?.message ?? e).slice(0, 80)}）——检查端点地址/代理/权限`);
  }
  if (res.ok) {
    let j: any = null;
    try { j = await res.json(); } catch { /* 200 但非 JSON——按结构异常报 */ }
    return Array.isArray(j?.choices)
      ? `连接成功——${host} 端点/密钥/模型可用`
      : `已连通但响应非标准 chat/completions 格式（${host}）——确认端点兼容 OpenAI 协议`;
  }
  const body = (await res.text().catch(() => '')).slice(0, 160);
  if (res.status === 401 || res.status === 403) {
    throw new Error(`密钥无效或无权限（HTTP ${res.status}）${body ? `：${body}` : ''}`);
  }
  if (res.status === 404) {
    throw new Error('端点路径或模型不存在（404）——检查地址是否以 /v1 结尾、模型名是否正确');
  }
  if (res.status === 402 || /balance|insufficient_quota|余额|欠费/i.test(body)) {
    throw new Error(`账户余额不足（HTTP ${res.status}）——请充值或换免费额度模型${body ? `：${body}` : ''}`);
  }
  throw new Error(`HTTP ${res.status}${body ? `：${body}` : ''}`);
}
