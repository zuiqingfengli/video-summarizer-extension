import type { LLMProvider, Settings } from '../types';
import { VideoSummaryError } from '../types';
import { OpenAICompatProvider } from './openai-compat';
import { GeminiNanoProvider } from './gemini-nano';

interface Deps { byok: LLMProvider; nano: LLMProvider }

export async function resolveProvider(settings: Settings, deps?: Deps): Promise<LLMProvider> {
  const d = deps ?? {
    byok: new OpenAICompatProvider({ endpoint: settings.endpoint, apiKey: settings.apiKey, model: settings.model }),
    nano: new GeminiNanoProvider(),
  };
  if (settings.providerMode === 'byok') {
    if (await d.byok.isAvailable()) return d.byok;
    throw new VideoSummaryError('NO_PROVIDER', 'BYOK 配置不完整，请检查设置');
  }
  if (settings.providerMode === 'nano') {
    if (await d.nano.isAvailable()) return d.nano;
    throw new VideoSummaryError('NO_PROVIDER', '当前浏览器不支持内置 AI（需 Chrome 128+）');
  }
  // auto
  if (await d.byok.isAvailable()) return d.byok;
  if (await d.nano.isAvailable()) return d.nano;
  throw new VideoSummaryError('NO_PROVIDER', '未配置 API Key 且浏览器不支持内置 AI，请前往设置');
}
