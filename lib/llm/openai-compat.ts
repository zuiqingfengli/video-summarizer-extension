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
      res = await this.fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
        body: JSON.stringify({
          model: this.cfg.model,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          temperature: 0.3, stream: false,
        }),
      });
    } catch (e) {
      // 网络层异常（断网、CORS、DNS）统一归类 LLM_FAILED，避免被上层兜底成 FETCH_FAILED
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
    if (!text) throw new VideoSummaryError('LLM_FAILED', '模型返回为空');
    return text;
  }
}
