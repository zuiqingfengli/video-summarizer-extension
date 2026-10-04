import type { LLMProvider, Prompt } from '../types';
import { VideoSummaryError } from '../types';

// 兼容 OpenAI /chat/completions 协议的 BYOK provider（DeepSeek、OpenAI、各类网关等）
export class OpenAICompatProvider implements LLMProvider {
  readonly id = 'byok';
  constructor(
    private cfg: { endpoint: string; apiKey: string; model: string },
    private fetcher: typeof fetch = fetch,
  ) {}

  async isAvailable() {
    return !!(this.cfg.endpoint && this.cfg.apiKey && this.cfg.model);
  }

  async complete({ system, user }: Prompt): Promise<string> {
    const url = `${this.cfg.endpoint.replace(/\/+$/, '')}/chat/completions`;
    let res: Response;
    try {
      // 必须取出再裸调：this.fetcher() 会让 this=provider 实例，
      // 原生 fetch 要求 this 是 WorkerGlobalScope/Window，否则抛 Illegal invocation
      const fetcher = this.fetcher;
      res = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
        body: JSON.stringify({
          model: this.cfg.model,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          temperature: 0.3, stream: false,
        }),
        signal: AbortSignal.timeout(60_000), // Chrome 103+；超时抛 AbortError，落入下方 catch 归一化为 LLM_FAILED
      });
    } catch (e) {
      if (e instanceof VideoSummaryError) throw e; // 注入的 fetcher 已归类时不再重复包装
      // 网络层异常（断网、CORS、DNS、超时）统一归类 LLM_FAILED，避免被上层兜底成 FETCH_FAILED
      throw new VideoSummaryError('LLM_FAILED', `LLM 网络请求失败: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 200);
      } catch { /* 读取错误体失败时不影响主错误 */ }
      throw new VideoSummaryError('LLM_FAILED', `LLM 请求失败 ${res.status}${detail ? `: ${detail}` : ''}`);
    }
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
}
