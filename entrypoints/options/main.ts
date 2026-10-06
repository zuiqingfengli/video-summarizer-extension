import { browser } from 'wxt/browser';
import { DEFAULT_SETTINGS, endpointOrigin, ensureEndpointPermission } from '../../lib/settings';
import { deleteHistoryEntry, listHistory } from '../../lib/history';
import { t } from '../../lib/i18n';
import type { Settings } from '../../lib/types';

// Chrome 只在 manifest 里自动替换 __MSG_——HTML 页面需 JS 自行填充（data-i18n 约定）
document.documentElement.lang = browser.i18n.getUILanguage();
document.title = t('optTitle');
document.querySelectorAll<HTMLElement>('[data-i18n]').forEach(el => {
  el.textContent = t(el.dataset.i18n!);
});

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
  ($('autoSum') as unknown as HTMLInputElement).checked = s.autoSummarize;
  ($('customPrompt') as unknown as HTMLTextAreaElement).value = s.customPrompt;
  ($('asrEnable') as unknown as HTMLInputElement).checked = s.asrEnabled;
  ($('asrMode') as unknown as HTMLSelectElement).value = s.asrMode;
  ($('asrLocalModel') as unknown as HTMLSelectElement).value = s.asrLocalModel;
  $('asrEndpoint').value = s.asrEndpoint;
  $('asrApiKey').value = s.asrApiKey;
  $('asrModel').value = s.asrModel;
  syncAsrMode();
  const preset = $('preset') as unknown as HTMLSelectElement;
  preset.value = [...preset.options].some(o => o.value === s.endpoint) ? s.endpoint : '';
  const asrPreset = $('asrPreset') as unknown as HTMLSelectElement;
  asrPreset.value = Object.keys(ASR_PRESETS).find(k => ASR_PRESETS[k].endpoint === s.asrEndpoint) ?? '';
}

$('preset').addEventListener('change', () => { if ($('preset').value) $('endpoint').value = $('preset').value; });
// ASR 预设：Groq 对大陆 IP 返回 403（区域封锁）；SiliconFlow 国内直连且中文识别强
const ASR_PRESETS: Record<string, { endpoint: string; model: string }> = {
  sf: { endpoint: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall' },
  groq: { endpoint: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo' },
  openai: { endpoint: 'https://api.openai.com/v1', model: 'whisper-1' },
};
$('asrPreset').addEventListener('change', () => {
  const p = ASR_PRESETS[($('asrPreset') as unknown as HTMLSelectElement).value];
  if (p) { $('asrEndpoint').value = p.endpoint; $('asrModel').value = p.model; }
});
// local 模式下 API 三件套无意义——整行显隐切换比禁用更直观
const ASR_API_ROWS = ['asrPreset', 'asrEndpoint', 'asrApiKey', 'asrModel'].map(id => $(id).closest('label')!);
function syncAsrMode() {
  const local = ($('asrMode') as unknown as HTMLSelectElement).value === 'local';
  ASR_API_ROWS.forEach(el => { el.style.display = local ? 'none' : ''; });
  ($('asrLocalRow') as HTMLElement).style.display = local ? '' : 'none';
}
$('asrMode').addEventListener('change', syncAsrMode);

$('save').addEventListener('click', async () => {
  const btn = $('save') as unknown as HTMLButtonElement;
  const settings: Settings = {
    providerMode: (document.querySelector('input[name=mode]:checked') as HTMLInputElement).value as Settings['providerMode'],
    endpoint: $('endpoint').value.trim(),
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim(),
    summaryLanguage: $('lang').value as 'zh' | 'en',
    panelDefaultOpen: ($('panelOpen') as unknown as HTMLInputElement).checked,
    autoSummarize: ($('autoSum') as unknown as HTMLInputElement).checked,
    customPrompt: ($('customPrompt') as unknown as HTMLTextAreaElement).value.trim(),
    asrEnabled: ($('asrEnable') as unknown as HTMLInputElement).checked,
    asrMode: ($('asrMode') as unknown as HTMLSelectElement).value === 'local' ? 'local' : 'api',
    asrLocalModel: ($('asrLocalModel') as unknown as HTMLSelectElement).value,
    asrEndpoint: $('asrEndpoint').value.trim(),
    asrApiKey: $('asrApiKey').value.trim(),
    asrModel: $('asrModel').value.trim(),
  };
  if (settings.endpoint && !endpointOrigin(settings.endpoint)) {
    showStatus(t('errEndpoint'), '#d97706');
    return;
  }
  if (settings.asrEnabled && settings.asrEndpoint && !endpointOrigin(settings.asrEndpoint)) {
    showStatus(t('errEndpoint'), '#d97706');
    return;
  }
  btn.disabled = true;
  try {
    // 权限申请必须在用户手势中（此处即 click handler），不能在 service worker。
    let permissionNote = '';
    if (settings.apiKey && settings.endpoint) {
      const granted = await ensureEndpointPermission(settings.endpoint);
      if (!granted) permissionNote = t('warnPerm');
    }
    // ASR 端点同样走 optional host permission 按需申请
    if (settings.asrEnabled && settings.asrApiKey && settings.asrEndpoint) {
      const granted = await ensureEndpointPermission(settings.asrEndpoint);
      if (!granted) permissionNote = t('warnPerm');
    }
    const res = await browser.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings }) as { ok?: boolean } | undefined;
    if (!res?.ok) {
      showStatus(t('errSave'), '#dc2626');
      return;
    }
    const incomplete = settings.providerMode === 'byok' && (!settings.endpoint || !settings.apiKey || !settings.model);
    if (incomplete) showStatus(`${t('saved')}${permissionNote}${t('warnIncomplete')}`, '#d97706');
    else showStatus(`${t('saved')}${permissionNote}`);
  } finally {
    btn.disabled = false;
  }
});

$('clearCache').addEventListener('click', async () => {
  const btn = $('clearCache') as unknown as HTMLButtonElement;
  btn.disabled = true;
  try {
    const res = await browser.runtime.sendMessage({ type: 'CLEAR_CACHE' }) as { ok?: boolean; cleared?: number } | undefined;
    showStatus(res?.ok ? t('clearedN', String(res.cleared ?? 0)) : t('errClear'), res?.ok ? '#059669' : '#dc2626');
    void renderHistory();
  } finally {
    btn.disabled = false;
  }
});

// 历史列表：标题一律 textContent 写入（防注入），链接来自缓存 _url 白名单域
async function renderHistory() {
  const box = $('history');
  try {
    const entries = await listHistory();
    box.textContent = '';
    if (!entries.length) {
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = t('historyEmpty');
      box.appendChild(p);
      return;
    }
    for (const e of entries) {
      const row = document.createElement('div');
      row.className = 'hrow';

      const tag = document.createElement('span');
      tag.className = `htag${e.kind === 'mm' ? ' mm' : ''}`;
      tag.textContent = e.kind === 'mm' ? t('tagMm') : t('tagSum');
      row.appendChild(tag);

      const src = document.createElement('span');
      src.className = 'htag src';
      src.textContent = e.source === 'bilibili' ? t('srcBili') : 'YouTube';
      row.appendChild(src);

      const titleWrap = document.createElement('span');
      titleWrap.className = 'htitle';
      if (e.url && /^https:\/\/(www\.youtube\.com|www\.bilibili\.com)\//.test(e.url)) {
        const a = document.createElement('a');
        a.href = e.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = e.title;
        titleWrap.appendChild(a);
      } else {
        titleWrap.textContent = e.title;
      }
      titleWrap.title = e.title;
      row.appendChild(titleWrap);

      const meta = document.createElement('span');
      meta.className = 'hmeta';
      meta.textContent = e.cachedAt
        ? new Date(e.cachedAt).toLocaleString(browser.i18n.getUILanguage(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        : e.vid;
      row.appendChild(meta);

      const del = document.createElement('button');
      del.className = 'hdel';
      del.textContent = t('btnDelete');
      del.addEventListener('click', async () => {
        await deleteHistoryEntry(e.key);
        row.remove();
        if (!box.querySelector('.hrow')) void renderHistory();
      });
      row.appendChild(del);

      box.appendChild(row);
    }
  } catch {
    box.textContent = t('historyLoadFail');
  }
}

void load();
void renderHistory();
