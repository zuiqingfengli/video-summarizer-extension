import { defineBackground } from 'wxt/sandbox';
import { browser } from 'wxt/browser';
import { handleAsk, handleExport, handleGetQaHistory, handleGetTranscript, handleMindmap, handleShare, handleSummarize } from '../lib/summarize-service';
import { getSettings, saveSettings } from '../lib/settings';
import { createProgressSender } from '../lib/progress';
import { recordOutcome } from '../lib/diagnostics';
import { MT, NANO_TARGET, type RuntimeMessage } from '../lib/messages';
import { createSingleFlight } from '../lib/single-flight';
import { requestIdentity } from '../lib/request-key';

export default defineBackground(() => {
  // —— SW 自建续命（闹钟版）——
  // 面板 VS_PING / offscreen ASR_PING 都依赖页面/文档计时器——标签页隐藏超过 5 分钟
  // 会被 Chrome 密集节流（≥1min/次），心跳断流 → SW 被收 → 长请求响应通道暴毙成
  // 裸 channel closed。alarms 由浏览器调度不经过页面，隐藏标签页照常触发。
  // 两只错开 15s 的 30s 周期闹钟叠加出 ~15s 事件节奏，覆盖单只延迟的边界竞态
  const KEEPALIVE = ['vs-ka-a', 'vs-ka-b'];
  let keepaliveDepth = 0; // 并行长请求计数，归零才停
  browser.alarms.onAlarm.addListener(() => { /* 事件分发本身就是续命 */ });
  const startKeepalive = () => {
    if (++keepaliveDepth !== 1) return;
    void browser.alarms.create(KEEPALIVE[0], { periodInMinutes: 0.5 });
    void browser.alarms.create(KEEPALIVE[1], { delayInMinutes: 0.25, periodInMinutes: 0.5 });
  };
  const stopKeepalive = () => {
    if (--keepaliveDepth > 0) return;
    keepaliveDepth = 0;
    void browser.alarms.clear(KEEPALIVE[0]);
    void browser.alarms.clear(KEEPALIVE[1]);
  };
  // 会跑几十秒~几十分钟的消息类型——SW 保活覆盖其全程。
  // GET_QA_HISTORY 只是 storage 读（毫秒级），不该触发续命闹钟
  const LONG_OPS = new Set<string>([MT.SUMMARIZE, MT.MINDMAP, MT.GET_TRANSCRIPT, MT.ASK_VIDEO, MT.EXPORT, MT.SHARE]);

  // 单飞去重：同一视频同一操作（requestIdentity 推导的身份）的并发请求复用同一
  // Promise，防「两个标签页同时总结 / 用户连点」触发两次付费 LLM/ASR 调用。
  // 结算后条目自动清除（失败可重试）。便宜/无副作用消息 identity=null 不参与。
  const single = createSingleFlight<string>();
  const dedup = <T>(msg: RuntimeMessage & { target?: string }, run: () => Promise<T>): Promise<T> => {
    const key = requestIdentity(msg);
    return key ? single(key, run) : run();
  };

  // 线上消息是 unknown：运行时校验前按协议形状收窄，后续 switch 享受联合判别
  browser.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
    const m = msg as (RuntimeMessage & { target?: string }) | undefined;
    // 交给 offscreen 文档处理：不同步返回 true、也不响应——避免抢占响应通道。
    // polyfill 类型要求监听器一致返回 true，这里实际想返回 undefined，故用 never 收窄。
    if (m?.target === NANO_TARGET) return undefined as never;
    // 保活心跳（面板长请求 VS_PING）——消息事件本身就在给 SW 续命，廉价响应即可
    if (m?.type === MT.VS_PING) {
      sendResponse({ ok: true });
      return true;
    }
    // ASR 音频走页面上下文下载（Referer=视频页 URL，bilivideo 防盗链放行）；
    // Range 分片拼装——单条消息回不了整段音频
    const tabId = _sender.tab?.id;
    const fetchAudio = tabId === undefined ? undefined : async (url: string) => {
      const SLICE = 8 * 1024 * 1024;
      const parts: BlobPart[] = [];
      let start = 0, total = Infinity;
      while (start < total) {
        const res: any = await browser.tabs.sendMessage(tabId, {
          type: MT.FETCH_AUDIO, url, start, end: start + SLICE - 1,
        });
        if (!res?.ok) {
          // 已有分片后 416（越界）= 文件尾——畸形 206（缺 Content-Range）时的安全收尾
          if (parts.length && String(res?.error ?? '').includes('416')) break;
          throw new Error(res?.error ?? '页面下载失败');
        }
        const bytes = Uint8Array.from(atob(String(res.b64 ?? '')), c => c.charCodeAt(0));
        if (!bytes.byteLength) break;
        parts.push(bytes);
        if (!res.ranged) break; // 服务器忽略 Range 给了整段
        total = Number(res.total) || Infinity;
        start += bytes.byteLength;
      }
      if (!parts.length) throw new Error('页面下载为空');
      return new Blob(parts);
    };
    const deps = { fetchAudio };
    // 诊断：handler 统一经 errorResult 返回 {ok:false, code, message}——
    // 在分发层按 ok 记账，5 个有外部接口的操作全覆盖且 handler 零改动
    const diagged = async <T extends { ok?: boolean; code?: string; message?: string }>(path: string, p: Promise<T>): Promise<T> => {
      const r = await p;
      void recordOutcome(browser.storage.local, path, r?.ok === true,
        r?.ok === false ? { code: r.code, message: r.message } : undefined);
      return r;
    };
    const isLong = !!m && LONG_OPS.has(m.type);
    if (isLong) startKeepalive();
    (async () => {
      try {
        // case 判别后 m 收窄为对应消息成员——handler 不再需要 as 断言
        switch (m?.type) {
          case MT.SUMMARIZE: {
            // 进度/流式增量经 PROGRESS 消息推回发起标签页（面板渲染骨架屏文案与实时输出）；
            // delta 合并发送防消息洪泛，响应前 flush 排空残 buffer
            const sender = tabId === undefined ? undefined : createProgressSender(
              // reqId 回显：同标签页 SPA 换视频后旧请求仍在飞，无关联号的推送
              // 会被新面板误收——页面侧按 reqId 丢弃不属于自己请求的流量
              info => browser.tabs.sendMessage(tabId, { type: MT.PROGRESS, reqId: m.reqId, ...info }).catch(() => {}));
            try {
              sendResponse(await dedup(m, () => diagged(`sum.${m.source}`, handleSummarize(m, deps, sender?.report))));
            } finally {
              sender?.flush();
            }
            break;
          }
          case MT.ASK_VIDEO:
            sendResponse(await dedup(m, () => diagged(`ask.${m.source}`, handleAsk(m, deps))));
            break;
          case MT.GET_QA_HISTORY:
            sendResponse(await handleGetQaHistory(m, deps));
            break;
          case MT.GET_TRANSCRIPT:
            sendResponse(await dedup(m, () => diagged(`tr.${m.source}`, handleGetTranscript(m, deps))));
            break;
          case MT.MINDMAP:
            sendResponse(await dedup(m, () => diagged(`mm.${m.source}`, handleMindmap(m, deps))));
            break;
          case MT.EXPORT:
            sendResponse(await handleExport(m, deps));
            break;
          case MT.SHARE:
            sendResponse(await dedup(m, () => diagged('share', handleShare(m, deps))));
            break;
          case MT.GET_SETTINGS:
            sendResponse({ ok: true, settings: await getSettings() });
            break;
          case MT.OPEN_OPTIONS:
            await browser.runtime.openOptionsPage();
            sendResponse({ ok: true });
            break;
          case MT.CLEAR_CACHE: {
            // 只清 sum:/mm:/tr: 前缀的缓存键，保留 settings 等非缓存数据；
            // qa: 是用户问答历史（资产不是缓存），"清缓存"不应连坐删掉——
            // 跨视频数量治理由 appendQaHistory 自带上限负责
            const all = await browser.storage.local.get(null);
            const keys = Object.keys(all).filter(k =>
              k.startsWith('sum:') || k.startsWith('mm:') || k.startsWith('tr:') || k.startsWith('qemb:') ||
              k === 'idx:history' || k === 'health:v1');
            if (keys.length) await browser.storage.local.remove(keys);
            sendResponse({ ok: true, cleared: keys.length });
            break;
          }
          case MT.SAVE_SETTINGS:
            // 注意：permissions.request 不能在 service worker 中调用（Chrome 要求
            // 用户手势上下文的扩展页面）。origin 权限申请由 options 页在保存按钮
            // click handler 中直接调用 ensureEndpointPermission 完成。
            await saveSettings(m.settings);
            sendResponse({ ok: true });
            break;
          default:
            // 未知消息类型：显式响应，避免调用方 sendMessage 悬挂 pending。
            sendResponse({ ok: false, code: 'FETCH_FAILED', message: 'unknown message type' });
        }
      } catch (e: any) {
        sendResponse({ ok: false, code: 'FETCH_FAILED', message: String(e?.message ?? e) });
      }
    })().finally(() => { if (isLong) stopKeepalive(); });
    return true;
  });

  // Alt+S：转发给当前标签页的 content script 切换面板；
  // 非视频页没有 content script，sendMessage 抛错静默吞掉
  browser.commands.onCommand.addListener(async (cmd) => {
    if (cmd !== 'toggle-panel') return;
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    try { await browser.tabs.sendMessage(tab.id, { type: MT.TOGGLE_PANEL }); } catch {}
  });

  // 工具栏图标点击 = Alt+S 的另一入口（action 无 popup 才有 onClicked）；
  // 点击 tab 无 content script（chrome://、商店、其他站）时静默失败
  browser.action.onClicked.addListener(tab => {
    if (tab?.id === undefined) return;
    void browser.tabs.sendMessage(tab.id, { type: MT.TOGGLE_PANEL }).catch(() => {});
  });

  // 首次安装直接开设置页——不配 BYOK 或 Nano 不可用时插件无法工作，
  // 用户不该自己摸去 chrome://extensions 找入口
  browser.runtime.onInstalled.addListener(details => {
    if (details.reason === 'install') void browser.runtime.openOptionsPage();
  });
});
