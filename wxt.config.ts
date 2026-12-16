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
    // 扩展图标：蓝底圆角方块 + 白色播放框/摘要行（1024 原图人工缩小到 16/32/48/128）
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
    // alarms：SW 自建续命——长任务期间挂周期闹钟投喂事件。面板心跳依赖 content
    // script 的 setInterval，标签页切后台后被 Chrome 密集节流（≥1min/次）会断流；
    // 闹钟由浏览器调度，不受页面节流影响。offscreen：Gemini Nano 的 Prompt API
    // 需要文档上下文，SW 里没有 window，借 offscreen 文档跑
    // unlimitedStorage：总结/字幕/问答缓存与 transcript 持久层会累积较多文本，
    // 默认 10MB 配额易写爆；申请后配额随磁盘放大（Chrome 不弹权限提示）
    permissions: ['storage', 'unlimitedStorage', 'offscreen', 'alarms'],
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
      // 问答「联网」开关：Bing 网页搜索（国内自动跳 cn.bing.com，同属 *.bing.com）；
      // DuckDuckGo Lite 降级源——Bing 验证页/故障时代理环境兜底
      '*://*.bing.com/*',
      '*://*.duckduckgo.com/*',
    ],
    optional_host_permissions: ['*://*/*'],
    // 工具栏图标入口：无 popup → 点击派发 action.onClicked，SW 转发 TOGGLE_PANEL
    // 给活动标签页（等价 Alt+S）。default_title 缺省即用扩展名
    action: {
      default_icon: {
        16: 'icon/16.png',
        32: 'icon/32.png',
      },
    },
    commands: {
      'toggle-panel': {
        suggested_key: { default: 'Alt+S' },
        description: '__MSG_cmdTogglePanel__',
      },
    },
  },
});
