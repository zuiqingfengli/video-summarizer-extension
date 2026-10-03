import type { LLMProvider, Settings } from '../types';
import { VideoSummaryError } from '../types';
import { OpenAICompatProvider } from './openai-compat';
import { GeminiNanoProvider } from './gemini-nano';

export interface Deps { byok: LLMProvider; nano: LLMProvider }

// 不探测即可确定的 provider 身份（缓存键用）：
// byok 的 isAvailable 是纯配置检查，auto 模式的选择结果由配置完整推导
export function providerKeyHint(settings: Settings): { provider: string; model: string } {
  const byokReady = !!(settings.endpoint && settings.apiKey && settings.model);
  const useByok = settings.providerMode === 'byok' || (settings.providerMode === 'auto' && byokReady);
  return useByok ? { provider: 'byok', model: settings.model } : { provider: 'nano', model: 'nano' };
}

// 探测抛异常视为不可用（保住 auto 兜底；生产 provider 内部已 catch，这里防注入实现）
const probe = (p: LLMProvider) => p.isAvailable().catch(() => false);

export async function resolveProvider(settings: Settings, deps?: Deps): Promise<LLMProvider> {
  const d = deps ?? {
    byok: new OpenAICompatProvider({ endpoint: settings.endpoint, apiKey: settings.apiKey, model: settings.model }),
    nano: new GeminiNanoProvider(),
  };
  if (settings.providerMode === 'byok') {
    if (await probe(d.byok)) return d.byok;
    throw new VideoSummaryError('NO_PROVIDER', 'BYOK 配置不完整，请检查设置');
  }
  if (settings.providerMode === 'nano') {
    if (await probe(d.nano)) return d.nano;
    throw new VideoSummaryError('NO_PROVIDER', '当前浏览器不支持内置 AI（需 Chrome 128+）');
  }
  // auto
  if (await probe(d.byok)) return d.byok;
  if (await probe(d.nano)) return d.nano;
  throw new VideoSummaryError('NO_PROVIDER', '未配置 API Key 且浏览器不支持内置 AI，请前往设置');
}
