import { browser } from 'wxt/browser';
import { DEFAULT_SETTINGS, endpointOrigin, ensureEndpointPermission } from '../../lib/settings';
import { deleteHistoryEntry, listHistory } from '../../lib/history';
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
      p.textContent = '暂无历史记录';
      box.appendChild(p);
      return;
    }
    for (const e of entries) {
      const row = document.createElement('div');
      row.className = 'hrow';

      const tag = document.createElement('span');
      tag.className = `htag${e.kind === 'mm' ? ' mm' : ''}`;
      tag.textContent = e.kind === 'mm' ? '导图' : '总结';
      row.appendChild(tag);

      const src = document.createElement('span');
      src.className = 'htag src';
      src.textContent = e.source === 'bilibili' ? 'B站' : 'YouTube';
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
        ? new Date(e.cachedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        : e.vid;
      row.appendChild(meta);

      const del = document.createElement('button');
      del.className = 'hdel';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        await deleteHistoryEntry(e.key);
        row.remove();
        if (!box.querySelector('.hrow')) void renderHistory();
      });
      row.appendChild(del);

      box.appendChild(row);
    }
  } catch {
    box.textContent = '历史加载失败';
  }
}

void load();
void renderHistory();
