// OpenAI 兼容 /embeddings 客户端（BYOK）。
// 默认指向 SiliconFlow 的 BAAI/bge-m3（免费、1024 维、中文强）。
// 设计原则：任何失败都抛错，由调用方（问答检索）捕获后退回 BM25——检索增强不能拖垮问答主流程。
export interface EmbedOptions {
  endpoint: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT = 30_000;

function embeddingsUrl(endpoint: string): string {
  return `${String(endpoint ?? '').trim().replace(/\/+$/, '')}/embeddings`;
}

// 单次请求：把 input 数组整体向量化。响应必须是 {data:[{embedding:number[]}]} 且条数与输入一致。
export async function embedTexts(input: string[], opts: EmbedOptions): Promise<number[][]> {
  const { endpoint, apiKey, model, timeoutMs = DEFAULT_TIMEOUT } = opts;
  const doFetch = opts.fetchImpl ?? fetch;
  if (!Array.isArray(input) || input.length === 0) return [];
  const res = await doFetch(embeddingsUrl(endpoint), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, input, encoding_format: 'float' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`embeddings HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const json = (await res.json()) as { data?: { embedding?: number[] }[] };
  const data = json?.data;
  if (!Array.isArray(data) || data.length !== input.length) {
    throw new Error(`embeddings 响应格式异常：期望 ${input.length} 条，实得 ${Array.isArray(data) ? data.length : 0}`);
  }
  return data.map(d => {
    if (!Array.isArray(d?.embedding)) throw new Error('embeddings 响应缺少向量');
    return d.embedding;
  });
}

// 批量请求：长转录一次几十个分块，分批降低单请求体积/超时风险（默认每批 16 条）。
export async function embedTextsBatched(
  input: string[],
  opts: EmbedOptions,
  batchSize = 16,
): Promise<number[][]> {
  if (!Array.isArray(input) || input.length === 0) return [];
  const size = Math.max(1, batchSize);
  const out: number[][] = [];
  for (let i = 0; i < input.length; i += size) {
    const vecs = await embedTexts(input.slice(i, i + size), opts);
    out.push(...vecs);
  }
  return out;
}
