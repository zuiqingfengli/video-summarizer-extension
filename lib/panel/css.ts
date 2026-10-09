// 设计基调：Kimi 式极简黑白——单强调色 #2563eb，其余全灰阶；
// 暗色经 CSS 变量 + prefers-color-scheme 跟随系统（YouTube/B站深色页不刺眼）。
export const CSS = `
:host{all:initial}
.vs-panel{--bg:#fff;--fg:#171717;--muted:#6b7280;--border:#e8e8e8;--card:#f7f7f8;--hover:#efefef;--accent:#2563eb;--chipbg:#eff6ff;--notice-bg:#fef3c7;--notice-fg:#92400e;--err:#b91c1c}
@media (prefers-color-scheme:dark){
.vs-panel{--bg:#161617;--fg:#e8e8ea;--muted:#9ca3af;--border:#2e2e32;--card:#1f1f22;--hover:#2a2a2e;--accent:#60a5fa;--chipbg:#1d3350;--notice-bg:#3a2f12;--notice-fg:#fbbf24;--err:#f87171}}
.vs-fab{position:fixed;right:16px;top:120px;z-index:99999;width:40px;height:40px;border-radius:50%;background:#2563eb;color:#fff;border:0;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 2px 10px rgba(37,99,235,.4);transition:transform .15s,box-shadow .15s}
.vs-fab:hover{transform:scale(1.08);box-shadow:0 4px 14px rgba(37,99,235,.5)}
.vs-fab svg{width:18px;height:18px}
.vs-panel{position:fixed;right:0;top:0;bottom:0;width:340px;z-index:99998;display:flex;flex-direction:column;background:var(--bg);color:var(--fg);font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;box-shadow:-2px 0 16px rgba(0,0,0,.18);animation:vs-in .18s ease-out}
@keyframes vs-in{from{transform:translateX(24px);opacity:0}to{transform:none;opacity:1}}
.vs-head{display:flex;justify-content:space-between;align-items:center;padding:12px 14px 6px;font-weight:600;font-size:14px}
.vs-head-btns{display:flex;gap:2px}
.vs-ibtn{display:flex;align-items:center;justify-content:center;width:30px;height:30px;border:0;border-radius:8px;background:transparent;color:var(--muted);cursor:pointer;transition:background .15s,color .15s}
.vs-ibtn:hover{background:var(--hover);color:var(--fg)}
.vs-ibtn:disabled{opacity:.4;cursor:default}
.vs-ibtn svg{width:16px;height:16px;display:block}
.vs-tabs{display:flex;gap:2px;padding:0 10px;border-bottom:1px solid var(--border)}
.vs-tab{flex:1;padding:8px 4px;border:0;background:none;font:inherit;font-size:13px;color:var(--muted);cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px;transition:color .15s}
.vs-tab:hover{color:var(--fg)}
.vs-tab.active{color:var(--fg);border-bottom-color:var(--accent);font-weight:600}
.vs-body{flex:1;overflow-y:auto;overflow-x:hidden;padding:14px}
.vs-summary-view,.vs-mindmap-view,.vs-qa-view{animation:vs-fade .15s ease}
@keyframes vs-fade{from{opacity:0}to{opacity:1}}
.vs-title{margin:0 0 8px;font-size:12px;color:var(--muted);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.vs-verdict{display:inline-block;margin:0 0 10px;padding:3px 10px;background:var(--chipbg);color:var(--accent);border-radius:7px;font-weight:600;font-size:12px}
.vs-debug{margin:8px 0 0;font-size:11px;color:var(--muted);font-family:monospace;word-break:break-all;opacity:.7}
.vs-tldr{margin:0 0 10px;font-weight:600}
.vs-points{margin:0 0 12px;padding-left:18px}
.vs-points li{margin:3px 0}
.vs-raw{white-space:pre-wrap}
.vs-chapter{display:block;width:100%;text-align:left;border:1px solid var(--border);border-radius:10px;background:var(--card);padding:9px 10px;margin:8px 0;cursor:pointer;font:inherit;color:var(--fg);transition:border-color .15s,transform .15s}
.vs-chapter:hover{border-color:var(--accent);transform:translateY(-1px)}
.vs-ts{display:inline-block;background:var(--chipbg);color:var(--accent);border-radius:5px;padding:0 7px;font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;margin-right:8px;line-height:1.7}
.vs-chapter b{font-weight:600}
.vs-chapter p{margin:4px 0 0;color:var(--muted)}
.vs-hint{color:var(--muted);font-size:12px}
.vs-stream{margin:0;white-space:pre-wrap;word-break:break-all;font:11px/1.7 ui-monospace,Consolas,monospace;color:var(--muted);max-height:100%;overflow-y:auto}
.vs-err{color:var(--err)}
.vs-retry{margin-top:8px;padding:5px 14px;border:1px solid var(--border);border-radius:8px;background:transparent;color:var(--fg);cursor:pointer;font:inherit}
.vs-retry:hover{background:var(--hover)}
.vs-go-settings{color:var(--accent)}
.vs-skel .vs-sk{display:block;height:13px;border-radius:6px;background:var(--hover);margin:11px 0;position:relative;overflow:hidden}
.vs-skel .vs-sk::after{content:'';position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.45),transparent);animation:vs-shimmer 1.2s infinite;transform:translateX(-100%)}
@keyframes vs-shimmer{to{transform:translateX(100%)}}
.vs-actions{padding:8px 12px;border-top:1px solid var(--border);display:flex;align-items:center;gap:2px}
.vs-track{flex:1;min-width:0;padding:5px 8px;border:1px solid var(--border);border-radius:8px;background:var(--card);color:var(--fg);font:inherit;font-size:12px;margin-right:6px}
.vs-tools{display:flex;gap:2px;margin-left:auto}
.vs-menu-wrap{position:relative}
.vs-menu{position:absolute;bottom:38px;right:0;background:var(--bg);border:1px solid var(--border);border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.16);padding:4px;min-width:132px;z-index:5}
.vs-menu button{display:flex;align-items:center;gap:8px;width:100%;padding:8px 10px;border:0;border-radius:6px;background:none;font:inherit;font-size:13px;color:var(--fg);cursor:pointer;text-align:left}
.vs-menu button:hover{background:var(--hover)}
.vs-qa{display:flex;gap:6px;padding:10px 12px;border-top:1px solid var(--border)}
.vs-qa-input{flex:1;min-width:0;padding:7px 10px;border:1px solid var(--border);border-radius:8px;background:var(--card);color:var(--fg);font:inherit}
.vs-qa-input:focus{outline:none;border-color:var(--accent)}
.vs-qa-send{flex:none;width:32px;height:32px;display:flex;align-items:center;justify-content:center;border:0;border-radius:8px;background:var(--accent);color:#fff;cursor:pointer}
.vs-qa-send:disabled{opacity:.5;cursor:default}
.vs-qa-send svg{width:15px;height:15px}
.vs-qa-web{flex:none;align-self:center;padding:5px 8px;border:1px solid var(--border);border-radius:8px;background:transparent;color:var(--muted);font:inherit;font-size:12px;cursor:pointer;transition:color .15s,border-color .15s}
.vs-qa-web.on{color:var(--accent);border-color:var(--accent);background:var(--chipbg);font-weight:600}
.vs-qa-src{margin-top:8px;padding-top:6px;border-top:1px dashed var(--border)}
.vs-qa-src-t{display:block;color:var(--muted);font-size:11px;margin-bottom:2px}
.vs-qa-src a{display:block;color:var(--accent);text-decoration:none;font-size:12px;line-height:1.8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vs-qa-src a:hover{text-decoration:underline}
.vs-qa-item{margin:0 0 10px;padding:10px 12px;background:var(--card);border-radius:10px}
.vs-qa-q{margin:0 0 6px;font-weight:600}
.vs-qa-a{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--fg)}
.vs-qa-empty{color:var(--muted);font-size:12px;margin:6px 0 0}
.vs-cc-search{position:sticky;top:-14px;z-index:2;width:100%;box-sizing:border-box;padding:7px 10px;margin-bottom:6px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:12px}
.vs-cc-search:focus{outline:none;border-color:var(--accent)}
.vs-cc-row{display:flex;gap:8px;width:100%;text-align:left;border:0;border-radius:8px;background:none;padding:5px 6px;cursor:pointer;font:inherit;color:var(--fg);transition:background .15s}
.vs-cc-row[hidden]{display:none}
.vs-cc-row:hover{background:var(--hover)}
.vs-cc-text{flex:1;min-width:0;overflow-wrap:anywhere}
.vs-notice{display:flex;justify-content:space-between;align-items:center;gap:8px;background:var(--notice-bg);color:var(--notice-fg);padding:7px 10px;border-radius:8px;margin-bottom:10px;font-size:12px}
.vs-notice a{color:var(--notice-fg);text-decoration:underline;cursor:pointer;white-space:nowrap}
.vs-mm ul{margin:4px 0 4px 2px;padding-left:16px;border-left:1px solid var(--border)}
.vs-mm li{margin:3px 0}
.vs-mm summary{cursor:pointer;font-weight:600}
.vs-mm>details>summary{font-size:14px}
`;
