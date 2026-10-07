import { browser } from 'wxt/browser';
import { DEFAULT_SETTINGS, endpointOrigin, ensureEndpointPermission } from '../../lib/settings';
import { testAsrEndpoint } from '../../lib/asr/bilibili';
import { deleteHistoryEntry, listHistory } from '../../lib/history';
import { createOffscreenSender } from '../../lib/llm/gemini-nano';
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
  ($('asrDevice') as unknown as HTMLSelectElement).value = s.asrLocalDevice;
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
  ($('asrDeviceRow') as HTMLElement).style.display = local ? '' : 'none';
  ($('asrModelBox') as HTMLElement).style.display = local ? '' : 'none';
}
$('asrMode').addEventListener('change', syncAsrMode);

// —— 本地 ASR 模型管理 ——
// transformers.js 把模型文件存进 Cache Storage（'transformers-cache'），
// 这里直接按 URL 里的模型 id 统计/清理；预下载走 offscreen 的 preload 消息。
const ASR_MODEL_IDS = ['whisper-tiny', 'whisper-base', 'whisper-small'] as const;
const ASR_TIER_KEY: Record<string, string> = {
  'whisper-tiny': 'asrTierTiny', 'whisper-base': 'asrTierBase', 'whisper-small': 'asrTierSmall',
};
const ASR_CACHE = 'transformers-cache';
let preloadBusy = false;

async function asrCacheStats(): Promise<Map<string, { files: number; bytes: number }>> {
  const out = new Map<string, { files: number; bytes: number }>();
  try {
    if (!('caches' in globalThis) || !(await caches.has(ASR_CACHE))) return out;
    const cache = await caches.open(ASR_CACHE);
    for (const req of await cache.keys()) {
      const m = /\/(whisper-(?:tiny|base|small))\//.exec(req.url);
      if (!m) continue;
      const s = out.get(m[1]) ?? { files: 0, bytes: 0 };
      s.files++;
      try {
        const res = await cache.match(req);
        const len = Number(res?.headers.get('content-length') ?? 0);
        if (len > 0) s.bytes += len;
      } catch { /* 单文件体积读取失败不影响统计 */ }
      out.set(m[1], s);
    }
  } catch { /* Cache API 不可用时按未下载显示 */ }
  return out;
}

async function deleteAsrModel(id: string) {
  try {
    if (!('caches' in globalThis) || !(await caches.has(ASR_CACHE))) return;
    const cache = await caches.open(ASR_CACHE);
    await Promise.all(
      (await cache.keys()).filter(r => r.url.includes(`/${id}/`)).map(r => cache.delete(r)),
    );
  } catch { /* 清理失败下次重试即可 */ }
}

const setModelStat = (id: string, text: string) => {
  const el = document.getElementById(`asrstat-${id}`);
  if (el) el.textContent = text;
};

const preloadSend = createOffscreenSender({
  target: 'asr-offscreen',
  timeoutMs: 900_000,
  timeoutError: () => new Error(t('asrModelTimeout')),
});

async function preloadAsrModel(id: string) {
  preloadBusy = true;
  let fail = '';
  setModelStat(id, `${t('asrModelLoading')}…`);
  try {
    const res: any = await preloadSend('preload', {
      model: id,
      device: ($('asrDevice') as unknown as HTMLSelectElement).value,
    });
    if (!res?.ok) throw new Error(String(res?.error ?? 'no response'));
    showStatus(t(res.device === 'webgpu' ? 'asrModelReadyGpu' : 'asrModelReadyCpu'));
  } catch (e) {
    fail = t('asrModelFail', String((e as Error)?.message ?? e).slice(0, 120));
  } finally {
    preloadBusy = false;
    await renderAsrModels();
    if (fail) setModelStat(id, fail);
  }
}

async function renderAsrModels() {
  const box = $('asrModels');
  box.textContent = '';
  const stats = await asrCacheStats();
  for (const id of ASR_MODEL_IDS) {
    const row = document.createElement('div');
    row.className = 'mrow';

    const name = document.createElement('span');
    name.className = 'mname';
    name.textContent = ASR_TIER_KEY[id] ? `${id} · ${t(ASR_TIER_KEY[id])}` : id;
    row.appendChild(name);

    const stat = document.createElement('span');
    stat.className = 'mstat';
    stat.id = `asrstat-${id}`;
    const s = stats.get(id);
    stat.textContent = s?.files
      ? t('asrModelCached', [String(s.files), s.bytes > 0 ? ` ~${Math.max(1, Math.round(s.bytes / 1048576))}MB` : ''])
      : t('asrModelNone');
    row.appendChild(stat);

    const dl = document.createElement('button');
    dl.className = 'mbtn dl';
    dl.textContent = t('btnDownload');
    dl.disabled = preloadBusy;
    dl.addEventListener('click', () => void preloadAsrModel(id));
    row.appendChild(dl);

    const del = document.createElement('button');
    del.className = 'mbtn danger';
    del.textContent = t('btnDelete');
    del.disabled = preloadBusy || !s?.files;
    del.addEventListener('click', async () => {
      del.disabled = true;
      await deleteAsrModel(id);
      void renderAsrModels();
    });
    row.appendChild(del);

    box.appendChild(row);
  }
}

// offscreen 的 ASR_PROGRESS 是广播——选项页直接收听（SW 只转发给发起标签页）。
// 该消息只在模型下载期间发出，谁触发的下载都会同步刷新对应行进度。
browser.runtime.onMessage.addListener((msg: any) => {
  if (msg?.type !== 'ASR_PROGRESS') return;
  const id = String(msg.model ?? '').split('/').pop() ?? '';
  const info = msg.info ?? {};
  const text = info.delta
    ? `${t('asrModelLoading')} ${info.i}/${info.n} ${info.delta}`
    : `${t('asrModelLoading')} ${info.i}/${info.n}`;
  setModelStat(id, text);
});

// —— ASR「测试当前配置」——按当前选中的识别方式测：
// api 档 = 用表单里的端点/密钥/模型发一个 0.5s 测试音频（表单未保存也生效）；
// local 档 = 探测 GPU 适配器 + 所选模型缓存状态（零下载，秒回）
async function localAsrCheck(): Promise<string> {
  const model = ($('asrLocalModel') as unknown as HTMLSelectElement).value;
  const devSel = ($('asrDevice') as unknown as HTMLSelectElement).value;
  let gpu = false;
  try { gpu = !!(navigator as any).gpu && await (navigator as any).gpu.requestAdapter(); } catch { /* 探测失败按无显卡 */ }
  const s = (await asrCacheStats()).get(model);
  const cacheText = s?.files
    ? t('asrModelCached', [String(s.files), s.bytes > 0 ? ` ~${Math.max(1, Math.round(s.bytes / 1048576))}MB` : ''])
    : t('asrTestNotCached');
  const devText = devSel === 'webgpu' && !gpu ? t('asrTestNoGpuWarn')
    : gpu ? t('asrTestGpuOk') : t('asrTestCpuOnly');
  return `${model}：${devText}；${cacheText}`;
}

$('asrTest').addEventListener('click', async () => {
  const btn = $('asrTest') as unknown as HTMLButtonElement;
  const out = $('asrTestResult');
  btn.disabled = true;
  out.style.color = '';
  out.textContent = t('asrTesting');
  try {
    const local = ($('asrMode') as unknown as HTMLSelectElement).value === 'local';
    if (local) {
      out.textContent = await localAsrCheck();
    } else {
      const asrEndpoint = $('asrEndpoint').value.trim();
      const asrApiKey = $('asrApiKey').value.trim();
      const asrModel = $('asrModel').value.trim();
      if (!asrEndpoint || !asrApiKey) throw new Error(t('asrTestNeedCfg'));
      if (!endpointOrigin(asrEndpoint)) throw new Error(t('errEndpoint'));
      // host 权限申请要在用户手势里——此处就是
      await ensureEndpointPermission(asrEndpoint);
      out.textContent = await testAsrEndpoint({ asrEndpoint, asrApiKey, asrModel });
    }
    out.style.color = 'var(--ok)';
  } catch (e) {
    out.style.color = 'var(--err)';
    out.textContent = String((e as Error)?.message ?? e);
  } finally {
    btn.disabled = false;
  }
});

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
    asrLocalDevice: ($('asrDevice') as unknown as HTMLSelectElement).value as Settings['asrLocalDevice'],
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
void renderAsrModels();
