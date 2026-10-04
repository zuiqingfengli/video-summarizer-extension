import { defineConfig } from 'wxt';

export default defineConfig({
  // 构建时间戳注入面板调试行——确认真机上跑的是哪版构建（新旧构建坑过多次）
  vite: () => ({
    define: { __BUILD_TS__: JSON.stringify(new Date().toISOString().slice(0, 16)) },
  }),
  manifest: {
    name: '视频总结',
    description: '一键生成视频结构化总结：要点 + 时间戳章节',
    permissions: ['storage', 'offscreen'],
    host_permissions: [
      '*://*.youtube.com/*',
      '*://*.bilibili.com/*',
      '*://*.hdslb.com/*',
      // Telegraph 分享发布（SW fetch 需要 host 权限；只发总结正文，不含密钥）
      '*://api.telegra.ph/*',
    ],
    optional_host_permissions: ['*://*/*'],
  },
});
