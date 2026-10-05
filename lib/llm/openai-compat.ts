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

  private buildBody(system: string, user: string, stream: boolean) {
    return JSON.stringify({
      model: this.cfg.model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature: 0.3, stream,
    });
  }
  private async post(url: string, system: string, user: string, stream: boolean, timeout: number): Promise<Response> {
    try {
      // 必须取出再裸调：this.fetcher() 会让 this=provider 实例，
      // 原生 fetch 要求 this 是 WorkerGlobalScope/Window，否则抛 Illegal invocation
      const fetcher = this.fetcher;
      return await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
        body: this.buildBody(system, user, stream),
        signal: AbortSignal.timeout(timeout), // Chrome 103+；超时抛 AbortError，落入下方 catch 归一化为 LLM_FAILED
      });
    } catch (e) {
      if (e instanceof VideoSummaryError) throw e; // 注入的 fetcher 已归类时不再重复包装
      // 网络层异常（断网、CORS、DNS、超时）统一归类 LLM_FAILED，避免被上层兜底成 FETCH_FAILED
      throw new VideoSummaryError('LLM_FAILED', `LLM 网络请求失败: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
  }
  private async checkOk(res: Response) {
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 200);
      } catch { /* 读取错误体失败时不影响主错误 */ }
      throw new VideoSummaryError('LLM_FAILED', `LLM 请求失败 ${res.status}${detail ? `: ${detail}` : ''}`);
    }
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
        let m: RegExpExecArray | null;
        while ((m = /\r?\n\r?\n/.exec(buf))) {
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
