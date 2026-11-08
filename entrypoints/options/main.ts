import { browser } from 'wxt/browser';
import { DEFAULT_SETTINGS, ensureEndpointPermission, validateEndpoint } from '../../lib/settings';
import { testAsrEndpoint } from '../../lib/asr/bilibili';
import { testChatEndpoint } from '../../lib/llm/openai-compat';
import { deleteHistoryEntry, listHistory } from '../../lib/history';
import { clearDiag, loadDiag } from '../../lib/diagnostics';
import { loadHealth, platformHealths, worstStatus } from '../../lib/platform-health';
import { loadUsage, usageTotals, usageToCsv, dayKey, type UsageState } from '../../lib/usage';
import { t } from '../../lib/i18n';
import { MT } from '../../lib/messages';
import type { Settings } from '../../lib/types';

// Chrome 只在 manifest 里自动替换 __MSG_——HTML 页面需 JS 自行填充（data-i18n 约定）
document.documentElement.lang = browser.i18n.getUILanguage();
document.title = t('optTitle');
document.querySelectorAll<HTMLElement>('[data-i18n]').forEach(el => {
  el.textContent = t(el.dataset.i18n!);
});

const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;

// 端点校验：返回错误文案（null 表示合法）。http 远程被拒（防密钥明文外泄），
// 本机回环（本地 Ollama）放行；非 http(s) 报通用错误。
function endpointError(endpoint: string): string | null {
  const v = validateEndpoint(endpoint);
  if (v.ok) return null;
  return v.reason === 'insecure' ? t('errInsecureEndpoint') : t('errEndpoint');
}

const statusEl = $('status');
let statusTimer: ReturnType<typeof setTimeout> | undefined;
function showStatus(text: string, color = '#059669') {
  statusEl.textContent = text;
  statusEl.style.color = color;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => (statusEl.textContent = ''), 4000);
}

async function load() {
  const res = await browser.runtime.sendMessage({ type: MT.GET_SETTINGS }) as { settings?: Partial<Settings> };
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
  $('asrEndpoint').value = s.asrEndpoint;
  $('asrApiKey').value = s.asrApiKey;
  $('asrModel').value = s.asrModel;
  ($('embedEnable') as unknown as HTMLInputElement).checked = s.embedEnabled;
  $('embedEndpoint').value = s.embedEndpoint;
  $('embedApiKey').value = s.embedApiKey;
  $('embedModel').value = s.embedModel;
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
// —— ASR「测试当前配置」——用表单里的端点/密钥/模型发一个 0.5s 测试音频（未保存也生效）
$('asrTest').addEventListener('click', async () => {
  const btn = $('asrTest') as unknown as HTMLButtonElement;
  const out = $('asrTestResult');
  btn.disabled = true;
  out.style.color = '';
  out.textContent = t('asrTesting');
  try {
    const asrEndpoint = $('asrEndpoint').value.trim();
    const asrApiKey = $('asrApiKey').value.trim();
    const asrModel = $('asrModel').value.trim();
    if (!asrEndpoint || !asrApiKey) throw new Error(t('asrTestNeedCfg'));
    const asrErr = endpointError(asrEndpoint);
    if (asrErr) throw new Error(asrErr);
    // host 权限申请要在用户手势里——此处就是
    await ensureEndpointPermission(asrEndpoint);
    out.textContent = await testAsrEndpoint({ asrEndpoint, asrApiKey, asrModel });
    out.style.color = 'var(--ok)';
  } catch (e) {
    out.style.color = 'var(--err)';
    out.textContent = String((e as Error)?.message ?? e);
  } finally {
    btn.disabled = false;
  }
});
// —— LLM「测试当前配置」——与 ASR 测试同款：表单值即发即测（未保存也生效），
// host 权限申请在用户手势里完成
$('llmTest').addEventListener('click', async () => {
  const btn = $('llmTest') as unknown as HTMLButtonElement;
  const out = $('llmTestResult');
  btn.disabled = true;
  out.style.color = '';
  out.textContent = t('asrTesting');
  try {
    const endpoint = $('endpoint').value.trim();
    const apiKey = $('apiKey').value.trim();
    const model = $('model').value.trim();
    if (!endpoint || !apiKey || !model) throw new Error(t('asrTestNeedCfg'));
    const epErr = endpointError(endpoint);
    if (epErr) throw new Error(epErr);
    await ensureEndpointPermission(endpoint);
    out.textContent = await testChatEndpoint({ endpoint, apiKey, model });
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
    asrEndpoint: $('asrEndpoint').value.trim(),
    asrApiKey: $('asrApiKey').value.trim(),
    asrModel: $('asrModel').value.trim(),
    embedEnabled: ($('embedEnable') as unknown as HTMLInputElement).checked,
    embedEndpoint: $('embedEndpoint').value.trim(),
    embedApiKey: $('embedApiKey').value.trim(),
    embedModel: $('embedModel').value.trim(),
  };
  if (settings.endpoint) {
    const err = endpointError(settings.endpoint);
    if (err) { showStatus(err, '#d97706'); return; }
  }
  if (settings.asrEnabled && settings.asrEndpoint) {
    const err = endpointError(settings.asrEndpoint);
    if (err) { showStatus(err, '#d97706'); return; }
  }
  if (settings.embedEnabled && settings.embedEndpoint) {
    const err = endpointError(settings.embedEndpoint);
    if (err) { showStatus(err, '#d97706'); return; }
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
    // 问答检索嵌入端点：Key 留空会复用 ASR Key，因此 (embedApiKey||asrApiKey) 有一个即可
    if (settings.embedEnabled && settings.embedEndpoint && (settings.embedApiKey || settings.asrApiKey)) {
      const granted = await ensureEndpointPermission(settings.embedEndpoint);
      if (!granted) permissionNote = t('warnPerm');
    }
    const res = await browser.runtime.sendMessage({ type: MT.SAVE_SETTINGS, settings }) as { ok?: boolean } | undefined;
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
    const res = await browser.runtime.sendMessage({ type: MT.CLEAR_CACHE }) as { ok?: boolean; cleared?: number } | undefined;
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
      del.textContent = '×';
      del.title = t('btnDelete');
      del.setAttribute('aria-label', t('btnDelete'));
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

// 诊断区：计数与失败详情一律 textContent（err.message 来自外部端点，属不可信文本）
const DIAG_OP: Record<string, string> = { sum: 'diagOpSum', tr: 'diagOpTr', ask: 'diagOpAsk', mm: 'diagOpMm', share: 'diagOpShare' };
function diagPathLabel(path: string): string {
  const [op, src] = path.split('.');
  const opText = DIAG_OP[op] ? t(DIAG_OP[op]) : op;
  const srcText = src === 'bilibili' ? t('srcBili') : src === 'youtube' ? 'YouTube' : (src ?? '');
  return srcText ? `${opText} · ${srcText}` : opText;
}
async function renderDiag() {
  const box = $('diag');
  try {
    const d = await loadDiag(browser.storage.local);
    box.textContent = '';
    const paths = Object.keys(d.counters).sort();
    if (!paths.length) {
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = t('diagEmpty');
      box.appendChild(p);
    }
    for (const path of paths) {
      const c = d.counters[path];
      const row = document.createElement('div');
      row.className = 'drow';
      const lp = document.createElement('span');
      lp.className = 'dpath';
      lp.textContent = diagPathLabel(path);
      const st = document.createElement('span');
      st.className = 'dstat';
      st.textContent = `${c.ok} ${t('diagOk')} / `;
      const f = document.createElement('span');
      f.className = 'dfail';
      f.textContent = String(c.fail);
      st.appendChild(f);
      st.appendChild(document.createTextNode(` ${t('diagFail')}`));
      row.append(lp, st);
      box.appendChild(row);
    }
    if (d.recent.length) {
      const cap = document.createElement('p');
      cap.className = 'hint';
      cap.textContent = t('diagRecent');
      box.appendChild(cap);
      for (const e of d.recent) {
        const row = document.createElement('div');
        row.className = 'drow';
        const meta = document.createElement('span');
        meta.className = 'dmeta';
        meta.textContent = new Date(e.at).toLocaleString(browser.i18n.getUILanguage(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        const lp = document.createElement('span');
        lp.className = 'dpath';
        lp.style.minWidth = '0';
        lp.textContent = diagPathLabel(e.path);
        const msg = document.createElement('span');
        msg.className = 'dmsg';
        msg.textContent = e.code ? `[${e.code}] ${e.msg}` : e.msg;
        msg.title = msg.textContent;
        row.append(meta, lp, msg);
        box.appendChild(row);
      }
    }
    await renderHealth(box);
    await renderDriftBanner();
  } catch {
    box.textContent = t('diagEmpty');
  }
}

// 平台健康：上游字幕/搜索接口成功率的漂移提示（全部 textContent，文案走 i18n）
const HEALTH_PLATFORM_LABEL: Record<string, string> = { youtube: 'YouTube', bilibili: t('srcBili'), websearch: 'Web' };
const HEALTH_STATUS_KEY: Record<string, string> = { ok: 'healthOk', degraded: 'healthDegraded', drift: 'healthDrift' };
async function renderHealth(box: HTMLElement): Promise<void> {
  const state = await loadHealth(browser.storage.local);
  const list = platformHealths(state).filter(p => p.ok + p.fail > 0);
  if (!list.length) return;
  const cap = document.createElement('p');
  cap.className = 'hint';
  cap.textContent = t('healthTitle');
  box.appendChild(cap);
  for (const p of list) {
    const row = document.createElement('div');
    row.className = 'drow';
    const lp = document.createElement('span');
    lp.className = 'dpath';
    lp.textContent = HEALTH_PLATFORM_LABEL[p.platform] ?? p.platform;
    const st = document.createElement('span');
    st.className = p.status === 'ok' ? 'dstat' : 'dfail';
    const pct = p.successRate === null ? '' : ` (${Math.round(p.successRate * 100)}%)`;
    st.textContent = `${t(HEALTH_STATUS_KEY[p.status])} · ${p.ok}/${p.ok + p.fail}${pct}`;
    row.append(lp, st);
    box.appendChild(row);
    // 非正常平台追加分路由明细：看清是哪一级（tt/gt/pot…、subtitle…、bing）在连续失败
    if (p.status !== 'ok') {
      const bad = p.routes
        .filter(r => r.stat.fail > 0)
        .sort((a, b) => b.stat.consecFail - a.stat.consecFail || b.stat.fail - a.stat.fail);
      for (const r of bad) {
        const sub = document.createElement('div');
        sub.className = 'drow sub';
        const nm = document.createElement('span');
        nm.className = 'dpath';
        nm.textContent = `↳ ${r.route}`;
        const info = document.createElement('span');
        info.className = 'dstat';
        info.textContent = `${t('healthFailCnt', String(r.stat.fail))} · ${t('healthConsecCnt', String(r.stat.consecFail))}`;
        sub.append(nm, info);
        box.appendChild(sub);
      }
    }
  }
}

// 顶部漂移横幅：任一平台 drift/degraded 时显性提示「疑似上游改版」，并给一键复制诊断。
// 关闭仅在本次会话内隐藏（sessionStorage），避免反复打扰但换页仍可见。
async function renderDriftBanner(): Promise<void> {
  const banner = $('driftBanner');
  let worst: ReturnType<typeof worstStatus> = 'ok';
  let names = '';
  try {
    const list = platformHealths(await loadHealth(browser.storage.local)).filter(p => p.ok + p.fail > 0);
    worst = worstStatus(list);
    names = list.filter(p => p.status === worst).map(p => HEALTH_PLATFORM_LABEL[p.platform] ?? p.platform).join(' / ');
  } catch { /* 读失败不弹横幅 */ }
  if (worst === 'ok' || sessionStorage.getItem('driftBannerHidden') === '1') {
    banner.hidden = true;
    banner.textContent = '';
    return;
  }
  banner.hidden = false;
  banner.className = `banner ${worst}`;
  banner.textContent = '';
  const icon = document.createElement('span');
  icon.className = 'bicon';
  icon.textContent = worst === 'drift' ? '⚠' : '!';
  const msg = document.createElement('span');
  msg.className = 'btext';
  msg.textContent = t(worst === 'drift' ? 'driftBannerDrift' : 'driftBannerDegraded', names);
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'ghost';
  copy.textContent = t('btnCopyDiag');
  copy.addEventListener('click', () => void copyDiag());
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'bclose';
  close.setAttribute('aria-label', t('btnDismiss'));
  close.textContent = '×';
  close.addEventListener('click', () => {
    sessionStorage.setItem('driftBannerHidden', '1');
    banner.hidden = true;
  });
  banner.append(icon, msg, copy, close);
}

// 一键复制诊断：接口计数 + 最近失败 + 平台健康，纯文本便于贴给作者排查。
async function copyDiag(): Promise<void> {
  try {
    const d = await loadDiag(browser.storage.local);
    const h = await loadHealth(browser.storage.local);
    const lines = ['# 视频总结诊断', `时间: ${new Date().toISOString()}`, '', '## 接口计数'];
    for (const path of Object.keys(d.counters).sort()) {
      const c = d.counters[path];
      lines.push(`${path}: ok=${c.ok} fail=${c.fail}`);
    }
    if (d.recent.length) {
      lines.push('', '## 最近失败');
      for (const e of d.recent) {
        lines.push(`${new Date(e.at).toISOString()} ${e.path}${e.code ? ` [${e.code}]` : ''} ${e.msg}`);
      }
    }
    const list = platformHealths(h).filter(p => p.ok + p.fail > 0);
    if (list.length) {
      lines.push('', '## 平台健康');
      for (const p of list) {
        const pct = p.successRate === null ? '' : ` (${Math.round(p.successRate * 100)}%)`;
        lines.push(`${p.platform}: ${p.status} ${p.ok}/${p.ok + p.fail}${pct}`);
      }
    }
    await navigator.clipboard.writeText(lines.join('\n'));
    showStatus(t('diagCopied'));
  } catch {
    showStatus(t('diagCopyFail'), '#dc2626');
  }
}

$('diagClear').addEventListener('click', async () => {
  await clearDiag(browser.storage.local);
  void renderDiag();
  showStatus(t('diagCleared'));
});

// 把用量数据下载为 CSV（仅本地生成 Blob，不联网）
function downloadUsageCsv(state: UsageState) {
  const blob = new Blob([usageToCsv(state)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `video-summarizer-usage-${dayKey(Date.now())}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// 用量看板：今日 / 近 7 天调用次数与估算 token（纯 textContent，估算值仅供参考）
async function renderUsage() {
  const box = $('usage');
  try {
    const st = await loadUsage(browser.storage.local);
    const today = usageTotals(st, 1);
    const week = usageTotals(st, 7);
    box.textContent = '';
    if (!today.calls && !week.calls) {
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = t('usageEmpty');
      box.appendChild(p);
      const note = document.createElement('p');
      note.className = 'hint';
      note.textContent = t('usageNote');
      box.appendChild(note);
      return;
    }
    const lines = [
      t('usageToday', [String(today.calls), String(today.estTokens)]),
      t('usage7d', [String(week.calls), String(week.estTokens)]),
      t('usageByKind', [String(week.byKind.summarize), String(week.byKind.ask), String(week.byKind.mindmap), String(week.byKind.share)]),
    ];
    for (const text of lines) {
      const row = document.createElement('div');
      row.className = 'drow';
      const lp = document.createElement('span');
      lp.className = 'dpath';
      lp.style.minWidth = '0';
      lp.textContent = text;
      row.appendChild(lp);
      box.appendChild(row);
    }
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = t('usageNote');
    box.appendChild(note);
    const exp = document.createElement('button');
    exp.type = 'button';
    exp.className = 'ghost';
    exp.style.marginTop = '6px';
    exp.textContent = t('usageExportBtn');
    exp.addEventListener('click', async () => {
      try {
        downloadUsageCsv(await loadUsage(browser.storage.local));
        showStatus(t('usageExported'));
      } catch {
        showStatus(t('usageExportFail'), '#dc2626');
      }
    });
    box.appendChild(exp);
  } catch {
    box.textContent = t('usageEmpty');
  }
}

void load();
void renderHistory();
void renderDiag();
void renderUsage();
