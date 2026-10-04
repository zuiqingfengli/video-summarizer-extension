import { defineBackground } from 'wxt/sandbox';
import { browser } from 'wxt/browser';
import { handleAsk, handleExport, handleMindmap, handleShare, handleSummarize, type AskRequest, type ExportRequest, type MindmapRequest, type ShareRequest, type SummarizeRequest } from '../lib/summarize-service';
import { getSettings, saveSettings } from '../lib/settings';

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
    // 交给 offscreen 文档处理：不同步返回 true、也不响应——避免抢占响应通道。
    // polyfill 类型要求监听器一致返回 true，这里实际想返回 undefined，故用 never 收窄。
    if (msg?.target === 'nano-offscreen') return undefined as never;
    (async () => {
      try {
        switch (msg?.type) {
          case 'SUMMARIZE':
            sendResponse(await handleSummarize(msg as SummarizeRequest));
            break;
          case 'ASK_VIDEO':
            sendResponse(await handleAsk(msg as AskRequest));
            break;
          case 'MINDMAP':
            sendResponse(await handleMindmap(msg as MindmapRequest));
            break;
          case 'EXPORT':
            sendResponse(await handleExport(msg as ExportRequest));
            break;
          case 'SHARE':
            sendResponse(await handleShare(msg as ShareRequest));
            break;
          case 'GET_SETTINGS':
            sendResponse({ ok: true, settings: await getSettings() });
            break;
          case 'OPEN_OPTIONS':
            await browser.runtime.openOptionsPage();
            sendResponse({ ok: true });
            break;
          case 'CLEAR_CACHE': {
            // 只清 sum:/mm: 前缀的缓存键，保留 settings 等非缓存数据
            const all = await browser.storage.local.get(null);
            const keys = Object.keys(all).filter(k => k.startsWith('sum:') || k.startsWith('mm:'));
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
});
