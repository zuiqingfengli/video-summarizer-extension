import { browser } from 'wxt/browser';
import { DEFAULT_SETTINGS, endpointOrigin, ensureEndpointPermission } from '../../lib/settings';
import type { Settings } from '../../lib/types';

const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;

const statusEl = $('status');
let statusTimer: ReturnType<typeof setTimeout> | undefined;
function showStatus(text: string, color = '#059669') {
  statusEl.textContent = text;
  statusEl.style.color = color;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => (statusEl.textContent = ''), 4000);
}

async function load() {
  const res = await browser.runtime.sendMessage({ type: 'GET_SETTINGS' }) as { settings?: Partial<Settings> };
  const s: Settings = { ...DEFAULT_SETTINGS, ...res?.settings };
  (document.querySelector(`input[name=mode][value=${s.providerMode}]`) as HTMLInputElement).checked = true;
  $('endpoint').value = s.endpoint;
  $('apiKey').value = s.apiKey;
  $('model').value = s.model;
  $('lang').value = s.summaryLanguage;
  ($('panelOpen') as unknown as HTMLInputElement).checked = s.panelDefaultOpen;
  const preset = $('preset') as unknown as HTMLSelectElement;
  preset.value = [...preset.options].some(o => o.value === s.endpoint) ? s.endpoint : '';
}

$('preset').addEventListener('change', () => { if ($('preset').value) $('endpoint').value = $('preset').value; });

$('save').addEventListener('click', async () => {
  const btn = $('save') as unknown as HTMLButtonElement;
  const settings: Settings = {
    providerMode: (document.querySelector('input[name=mode]:checked') as HTMLInputElement).value as Settings['providerMode'],
    endpoint: $('endpoint').value.trim(),
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim(),
    summaryLanguage: $('lang').value as 'zh' | 'en',
    panelDefaultOpen: ($('panelOpen') as unknown as HTMLInputElement).checked,
  };
  if (settings.endpoint && !endpointOrigin(settings.endpoint)) {
    showStatus('Endpoint 不是有效的 http(s) URL', '#d97706');
    return;
  }
  btn.disabled = true;
  try {
    // 权限申请必须在用户手势中（此处即 click handler），不能在 service worker。
    let permissionNote = '';
    if (settings.apiKey && settings.endpoint) {
      const granted = await ensureEndpointPermission(settings.endpoint);
      if (!granted) permissionNote = '（endpoint 权限未授予，BYOK 请求可能失败）';
    }
    const res = await browser.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings }) as { ok?: boolean } | undefined;
    if (!res?.ok) {
      showStatus('保存失败', '#dc2626');
      return;
    }
    const incomplete = settings.providerMode === 'byok' && (!settings.endpoint || !settings.apiKey || !settings.model);
    if (incomplete) showStatus(`已保存${permissionNote}，但 BYOK 配置不完整`, '#d97706');
    else showStatus(`已保存${permissionNote}`);
  } finally {
    btn.disabled = false;
  }
});

$('clearCache').addEventListener('click', async () => {
  const btn = $('clearCache') as unknown as HTMLButtonElement;
  btn.disabled = true;
  try {
    const res = await browser.runtime.sendMessage({ type: 'CLEAR_CACHE' }) as { ok?: boolean; cleared?: number } | undefined;
    showStatus(res?.ok ? `已清除 ${res.cleared ?? 0} 条缓存` : '清除失败', res?.ok ? '#059669' : '#dc2626');
  } finally {
    btn.disabled = false;
  }
});

void load();
