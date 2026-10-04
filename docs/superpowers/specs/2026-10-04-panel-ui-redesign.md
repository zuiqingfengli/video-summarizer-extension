# 面板 UI 重设计：Kimi 式极简黑白 + 系统暗色

日期：2026-10-04 · 状态：已批准（用户选定方向 A + 跟随系统暗色 + 直接实现）

## 背景

市场调研结论：Glasp 的 tab 导航、Eightify 的时间戳卡片、Kimi 的黑白极简风是品类共识。
当前面板问题：7 个文字按钮无层级、导图功能不可发现、无暗色、无骨架屏、无品牌识别。

## 方案

- 顶部：标题 + 设置/关闭 SVG icon 按钮
- Tab 栏：总结 | 导图 | 问答（导图 tab 首次激活时懒加载生成）
- 底部工具栏：字幕轨下拉（>1 轨显示）+ 导出下拉菜单（MD/SRT）+ 重新生成/复制MD/分享 icon
- FAB：40px 圆球 + tooltip
- 配色：CSS 变量一套，`prefers-color-scheme: dark` 自动切暗色；唯一强调色 #2563eb
- 章节时间戳 → chip；加载态 → shimmer 骨架屏；面板滑入动画
- 问答移入独立 view（气泡卡片），QA 输入栏仅在问答 tab 显示；regenerate 不再清空 QA 记录

## 约束

- render.ts markup 与 class 名不变（tests/render.test.ts 锚定）
- Shadow DOM closed + escapeHtml 全保留；icon 内联 SVG 零依赖
- 面板 340px 宽不变
