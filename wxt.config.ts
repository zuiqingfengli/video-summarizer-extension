import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: {
    name: '视频总结',
    description: '一键生成视频结构化总结：要点 + 时间戳章节',
    permissions: ['storage', 'offscreen'],
    host_permissions: [
      '*://*.youtube.com/*',
      '*://*.bilibili.com/*',
      'https://aisubtitle.hdslb.com/*',
    ],
    optional_host_permissions: ['*://*/*'],
  },
});
