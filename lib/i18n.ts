import { browser } from 'wxt/browser';

// WXT 的 i18n 类型 Omit 了 getMessage（WXT 自己的 i18n 封装占名）——
// 运行时仍是标准 chrome.i18n，收窄为实际可用的接口
const i18nApi = browser.i18n as unknown as {
  getMessage(name: string, substitutions?: string | string[]): string;
  getUILanguage(): string;
};

// 面板/选项页文案统一入口：getMessage 未命中时回退 key 本身（防空白 UI）
export const t = (key: string, subs?: string | number | Array<string | number>) =>
  i18nApi.getMessage(key, subs as string | string[]) || key;

// SW 返回的错误 message 是中文——英文 UI 下按 code 映射成本地化文案；
// zh UI 保留 SW 原文（信息更具体）
export const uiIsZh = () => i18nApi.getUILanguage().toLowerCase().startsWith('zh');

const ERR_KEY: Record<string, string> = {
  NO_CAPTIONS: 'errNoCaptions',
  NEED_LOGIN: 'errNeedLogin',
  NO_PROVIDER: 'errNoProvider',
  FETCH_FAILED: 'errFetchFailed',
  LLM_FAILED: 'errLlmFailed',
};

export function errText(res: { code?: string; message?: string } | undefined, fallbackKey = 'errGeneric'): string {
  if (!res) return t(fallbackKey);
  if (uiIsZh()) return res.message || t(fallbackKey);
  return (res.code && ERR_KEY[res.code] ? t(ERR_KEY[res.code]) : '') || res.message || t(fallbackKey);
}
