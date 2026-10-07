import { defineConfig } from 'wxt';

export default defineConfig({
  // 构建时间戳注入面板调试行——确认真机上跑的是哪版构建（新旧构建坑过多次）
  vite: () => ({
    define: { __BUILD_TS__: JSON.stringify(new Date().toISOString().slice(0, 16)) },
  }),
  manifest: {
    default_locale: 'zh_CN',
    name: '__MSG_extName__',
    description: '__MSG_extDesc__',
    // alarms：SW 自建续命——长任务期间挂周期闹钟投喂事件。面板心跳依赖 content
    // script 的 setInterval，标签页切后台后被 Chrome 密集节流（≥1min/次）会断流；
    // 闹钟由浏览器调度，不受页面节流影响
    permissions: ['storage', 'offscreen', 'alarms'],
    // 本地 ASR（transformers.js/ONNX Runtime）要在 offscreen 页面实例化 WASM，
    // MV3 默认 CSP 不带 wasm-unsafe-eval 会拒
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    host_permissions: [
      '*://*.youtube.com/*',
      '*://*.bilibili.com/*',
      '*://*.hdslb.com/*',
      // B站音频 CDN（无字幕 ASR 兜底下载音轨；playurl 返回的 upos 域名在此域下）
      '*://*.bilivideo.com/*',
      // B站老 CDN 域——backupUrl 备用镜像会指向 acgvideo.com
      '*://*.acgvideo.com/*',
      // Telegraph 分享发布（SW fetch 需要 host 权限；只发总结正文，不含密钥）
      '*://api.telegra.ph/*',
    ],
    optional_host_permissions: ['*://*/*'],
    commands: {
      'toggle-panel': {
        suggested_key: { default: 'Alt+S' },
        description: '__MSG_cmdTogglePanel__',
      },
    },
  },
});
