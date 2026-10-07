import { defineBackground } from 'wxt/sandbox';
import { browser } from 'wxt/browser';
import { handleAsk, handleExport, handleGetQaHistory, handleGetTranscript, handleMindmap, handleShare, handleSummarize, type AskRequest, type ExportRequest, type MindmapRequest, type ShareRequest, type SummarizeRequest } from '../lib/summarize-service';
import { getSettings, saveSettings } from '../lib/settings';
import { createProgressSender } from '../lib/progress';
import { transcribeLocalChunk } from '../lib/asr/local';

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
    // 交给 offscreen 文档处理：不同步返回 true、也不响应——避免抢占响应通道。
    // polyfill 类型要求监听器一致返回 true，这里实际想返回 undefined，故用 never 收窄。
    if (msg?.target === 'nano-offscreen' || msg?.target === 'asr-offscreen') return undefined as never;
    // 本地 ASR 模型下载/识别进度：offscreen → 本监听器 → 转发发起标签页的面板
    if (msg?.type === 'ASR_PROGRESS') {
      if (typeof msg.tabId === 'number') {
        browser.tabs.sendMessage(msg.tabId, { type: 'PROGRESS', ...msg.info }).catch(() => {});
      }
      sendResponse({ ok: true });
      return true;
    }
    // 保活心跳（offscreen 长任务 ASR_PING / 面板长请求 VS_PING）——
    // 消息事件本身就在给 SW 续命，廉价响应即可
    if (msg?.type === 'ASR_PING' || msg?.type === 'VS_PING') {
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
          type: 'FETCH_AUDIO', url, start, end: start + SLICE - 1,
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
    // 本地 ASR 转写：tabId 绑进闭包供 offscreen 进度回传定位面板；
    // B站内容按中文约束解码器语种——噪声输入下抑制英文单词幻觉
    const localAsr = tabId === undefined ? undefined
      : (audio: Blob, model: string, device?: string) =>
        transcribeLocalChunk(audio, model, tabId, device, msg?.source === 'bilibili' ? 'zh' : undefined);
    const deps = { fetchAudio, localAsr };
    (async () => {
      try {
        switch (msg?.type) {
          case 'SUMMARIZE': {
            // 进度/流式增量经 PROGRESS 消息推回发起标签页（面板渲染骨架屏文案与实时输出）；
            // delta 合并发送防消息洪泛，响应前 flush 排空残 buffer
            const sender = tabId === undefined ? undefined : createProgressSender(
              info => browser.tabs.sendMessage(tabId, { type: 'PROGRESS', ...info }).catch(() => {}));
            try {
              sendResponse(await handleSummarize(msg as SummarizeRequest, deps, sender?.report));
            } finally {
              sender?.flush();
            }
            break;
          }
          case 'ASK_VIDEO':
            sendResponse(await handleAsk(msg as AskRequest, deps));
            break;
          case 'GET_QA_HISTORY':
            sendResponse(await handleGetQaHistory(msg as AskRequest, deps));
            break;
          case 'GET_TRANSCRIPT':
            sendResponse(await handleGetTranscript(msg as SummarizeRequest, deps));
            break;
          case 'MINDMAP':
            sendResponse(await handleMindmap(msg as MindmapRequest, deps));
            break;
          case 'EXPORT':
            sendResponse(await handleExport(msg as ExportRequest, deps));
            break;
          case 'SHARE':
            sendResponse(await handleShare(msg as ShareRequest, deps));
            break;
          case 'GET_SETTINGS':
            sendResponse({ ok: true, settings: await getSettings() });
            break;
          case 'OPEN_OPTIONS':
            await browser.runtime.openOptionsPage();
            sendResponse({ ok: true });
            break;
          case 'CLEAR_CACHE': {
            // 只清 sum:/mm:/qa:/tr: 前缀的缓存键，保留 settings 等非缓存数据
            const all = await browser.storage.local.get(null);
            const keys = Object.keys(all).filter(k =>
              k.startsWith('sum:') || k.startsWith('mm:') || k.startsWith('qa:') || k.startsWith('tr:'));
            if (keys.length) await browser.storage.local.remove(keys);
            sendResponse({ ok: true, cleared: keys.length });
            break;
          }
          case 'SAVE_SETTINGS':
            // 注意：permissions.request 不能在 service worker 中调用（Chrome 要求
            // 用户手势上下文的扩展页面）。origin 权限申请由 options 页在保存按钮
            // click handler 中直接调用 ensureEndpointPermission 完成。
            await saveSettings(msg.settings);
            sendResponse({ ok: true });
            break;
          default:
            // 未知消息类型：显式响应，避免调用方 sendMessage 悬挂 pending。
            sendResponse({ ok: false, code: 'FETCH_FAILED', message: 'unknown message type' });
        }
      } catch (e: any) {
        sendResponse({ ok: false, code: 'FETCH_FAILED', message: String(e?.message ?? e) });
      }
    })();
    return true;
  });

  // Alt+S：转发给当前标签页的 content script 切换面板；
  // 非视频页没有 content script，sendMessage 抛错静默吞掉
  browser.commands.onCommand.addListener(async (cmd) => {
    if (cmd !== 'toggle-panel') return;
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    try { await browser.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' }); } catch {}
  });
});
