export const panelCss = `
.ar .agent-filter { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; align-items: center; }
.ar .agent-filter .filter-pill { display: inline-flex; align-items: center; gap: 6px; }

.ar{
  --base:var(--dsw-alias-bg-base,Canvas);
  --layer:var(--dsw-alias-bg-layer-1,light-dark(#fff,#202124));
  --ink:var(--dsw-alias-label-primary,CanvasText);
  --muted:var(--dsw-alias-label-secondary,light-dark(#656d78,#a9b0bb));
  --line:var(--dsw-alias-border-l2,light-dark(#dedfe4,#393b40));
  --hairline:color-mix(in srgb,var(--line) 65%,transparent);
  --hover:var(--dsw-alias-interactive-bg-hover,light-dark(#f2f5f8,#2c3036));
  --accent:var(--dsw-alias-state-business-primary,light-dark(#2067c4,#90b8ff));
  --wash:color-mix(in srgb,var(--accent) 10%,transparent);
  --warn:var(--dsw-alias-state-warn-label,light-dark(#995b07,#e8bd75));
  --error:var(--dsw-alias-state-error-primary,light-dark(#bc3939,#f28b82));
  --ok:light-dark(#14805e,#5bc9a0);
  --gutter:clamp(16px,3.8%,48px);
  --caption:12px;
  --secondary:13px;
  --body-size:14px;
  --title-size:15px;
  --list-title-size:14px;
  --relay-title-size:13px;
  --relay-parent-size:14px;
  --meta-size:12px;
  --heading:18px;
  --subtle:color-mix(in srgb,var(--ink) 3%,var(--layer));
  --sea:light-dark(#00776f,#69d6c6);
  --key:color-mix(in srgb,var(--sea) 72%,var(--accent));
  --tint:color-mix(in srgb,var(--key) 10%,transparent);
  --control-height:32px;
  --control-pad:12px;
  --control-font:var(--secondary);
  --control-line:20px;
  container:conch / inline-size;
  height:100%;min-height:0;overflow:auto;display:flex;flex-direction:column;
  background:var(--base);color:var(--ink);font-family:"SF Pro Text","PingFang SC","Microsoft YaHei UI","Noto Sans CJK SC",sans-serif;
  font-size:var(--body-size);line-height:1.6;font-weight:400;text-rendering:optimizeLegibility;
  -webkit-font-smoothing:antialiased;isolation:isolate
}
.ar,.ar *{box-sizing:border-box}
.ar :is(h1,h2,h3,strong){font-weight:600}
.ar button{letter-spacing:inherit}
.ar ::selection{background:color-mix(in srgb,var(--key) 24%,transparent)}
.ar input[type=checkbox]{accent-color:var(--key)}
.ar svg{display:block;flex:none}
.ar :is(button,input,select,textarea){font:inherit;color:inherit;margin:0}
.ar button,.ar summary{cursor:pointer}
.ar button:disabled{cursor:not-allowed;opacity:.48}
.ar :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.ar :where(button,.btn-star,input:not([type=checkbox]),select,textarea){
  border:1px solid var(--line);border-radius:7px;background:var(--layer);min-width:0
}
.ar :is(button,.btn-star,.btn-feedback):where(:not(.tab-btn,.filter-pill,.list-row,.branch-row,.setup-nav-item,.setup-mode-option,.alias-preview,.alias-tag button)){
  display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;
  height:var(--control-height);padding:0 var(--control-pad);flex-shrink:0;
  font-size:var(--control-font);line-height:var(--control-line);font-weight:500;
  transition:background .14s,border-color .14s,color .14s
}
.ar .setup-skill-tags,.ar .alias-entry{--control-height:28px;--control-pad:8px;--control-font:var(--caption)}
.ar :is(button,.btn-star,.btn-feedback):hover:not(:disabled){background:var(--hover)}
.ar .primary,.ar .primary:hover:not(:disabled){color:light-dark(white,#0a2425);background:var(--key);border-color:transparent}
.ar .primary:hover:not(:disabled){background:color-mix(in srgb,var(--key) 87%,var(--ink))}
.ar .btn-subtle{background:transparent;border-color:transparent;color:var(--muted)}
.ar .btn-subtle:hover:not(:disabled){color:var(--ink)}
.ar .btn-star,.ar .btn-feedback{color:var(--muted);border-color:transparent;background:transparent;text-decoration:none}
.ar .star-ico{color:light-dark(#bb7b09,#efba51)}
.ar .issue-ico{color:var(--accent)}
.ar .muted{color:var(--muted)}.ar .small{font-size:var(--secondary)}
.ar .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.ar .good{color:var(--ok)}.ar .error,.ar .bad,.ar .danger-btn{color:var(--error)}.ar .warn{color:var(--warn)}
.ar h2{font-size:17px;margin:0;font-weight:600}.ar p{margin:4px 0}
.ar .row,.ar .actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ar .between{justify-content:space-between}
.ar .topbar,.ar .body{width:100%;max-width:1192px;margin-inline:auto;padding-inline:var(--gutter)}
.ar .topbar,.ar .topbar-left,.ar .tabs,.ar .topbar-actions{display:flex;align-items:center;flex-wrap:wrap}
.ar .topbar{justify-content:space-between;gap:0 16px;border-bottom:1px solid var(--line);flex:none}
.ar .topbar-left{gap:0;min-width:0}
.ar .topbar-actions{gap:9px;min-height:72px}
.ar .tabs{gap:20px}
.ar .tab-btn{display:inline-flex;align-items:center;gap:6px;height:72px;padding:0 5px;position:relative;background:transparent;border:0;font-size:var(--secondary);font-weight:500;color:var(--muted)}
.ar .tab-btn:hover:not(:disabled){color:var(--ink);background:transparent}
.ar .tab-btn.active{color:var(--key);font-size:var(--title-size);font-weight:600}
.ar .tab-btn.active::after{content:"";position:absolute;inset:auto 0 -1px;height:2px;border-radius:2px;background:var(--key)}
.ar .tab-count{font-size:var(--caption);line-height:20px;padding:0 7px;border-radius:10px;color:var(--muted);background:color-mix(in srgb,var(--ink) 6%,transparent);font-variant-numeric:tabular-nums}
.ar .active .tab-count{color:var(--key);background:var(--tint)}
.ar .body{padding-block:22px 30px;flex:1 0 auto}
.ar .body-wide{flex:1;min-height:0;display:flex;flex-direction:column}
.ar .notice{padding:12px 14px;border:1px solid var(--line);border-radius:9px;margin-bottom:14px;background:var(--layer);overflow-wrap:anywhere}
.ar .toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px}
.ar .filter-pills{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.ar .filter-pill{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 13px;border-radius:8px;border:0;background:transparent;font-size:var(--secondary);font-weight:500;line-height:18px;color:var(--muted)}
.ar .filter-pill:hover:not(:disabled){color:var(--ink)}
.ar .filter-pill.active,.ar .filter-pill.active:hover:not(:disabled){background:var(--tint);color:var(--key);font-weight:600}
.ar .clear-filter:disabled{visibility:hidden}
.ar .toolbar .clear-filter{order:-1}
.ar .pagination{margin-top:14px;justify-content:flex-end}
.ar input:not([type=checkbox]),.ar select,.ar textarea{width:100%;height:36px;font-size:var(--body-size);line-height:20px;padding:0 10px;color:var(--ink)}
.ar textarea{height:auto;padding-block:9px;resize:vertical;line-height:1.6}
.ar select{appearance:none;padding-right:30px;background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);background-position:calc(100% - 15px) 50%,calc(100% - 11px) 50%;background-size:4px 4px;background-repeat:no-repeat}
.ar select option{background:var(--layer);color:var(--ink)}
.ar .toolbar select{width:auto;height:32px;font-size:var(--secondary);line-height:20px}
.ar .status-dot,.ar .setup-dot{width:7px;height:7px;border-radius:50%;flex:none;display:inline-block}
.ar .dot-ok,.ar .setup-dot.ok{background:var(--ok)}
.ar .dot-run{background:var(--accent)}
.ar .dot-warn,.ar .setup-dot.warn{background:var(--warn)}
.ar .setup-dot.bad{background:var(--error)}
.ar .dot-muted,.ar .setup-dot.idle{background:var(--muted);opacity:.65}
.ar .list-box,.ar .setup-inline-wrap{border:1px solid var(--hairline);border-radius:14px;background:var(--layer);overflow:hidden;box-shadow:0 2px 5px #091e3304}
.ar .list-box:focus-within{border-color:var(--line)}
.ar .list-row,.ar .list-head,.ar .branch-row{
  width:100%;min-height:58px;border:0;border-radius:0;background:transparent;text-align:left;padding:12px 20px;
  display:flex;align-items:center;justify-content:space-between;gap:16px;transition:background .12s
}
.ar :is(.list-row,.branch-row):focus-visible{outline-offset:-2px}
.ar .list-row:not(:last-child),.ar .list-head{border-bottom:1px solid var(--hairline)}
.ar .list-head{background:var(--subtle);min-height:42px;padding-block:9px;font-size:var(--secondary);font-weight:500;color:var(--muted)}
.ar .row-left,.ar .agent-col,.ar .row-right,.ar .status-inline,.ar .alias-agent-name{display:flex;align-items:center}
.ar .row-left{gap:14px;min-width:0;flex:1}
.ar .agent-col{font-size:var(--body-size);font-weight:500;width:140px;flex:none;white-space:nowrap;gap:8px}
.ar .agent-mark{display:inline-grid;place-items:center;width:23px;height:23px;flex:none;color:var(--ink)}
.ar .agent-mark :is(img,svg){display:block;width:88%;height:88%;object-fit:contain}
.ar [data-agent-logo=codex]{color:light-dark(#1069ce,#82baff)}
.ar [data-agent-logo=codex] svg,.ar [data-agent-logo=agy] img{width:100%;height:100%}
.ar [data-agent-logo=hermes] img{border-radius:25%}
.ar [data-agent-logo=doubao] img{border-radius:50%}
.ar [data-agent-logo=workbuddy] img{width:100%;height:100%;border-radius:22%}
.ar [data-agent-logo=general]{color:var(--muted)}
.ar .agent-direction,.ar .agent-endpoint{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.ar .agent-direction{gap:4px 8px;flex-wrap:wrap}
.ar .list-head .agent-col{font-size:inherit}
.ar .row-title{font-size:var(--list-title-size);font-weight:550;line-height:21px;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ar .row-right{gap:20px;flex:none;font-size:var(--secondary)}
.ar .status-inline{gap:8px;width:88px;white-space:nowrap}
.ar :is(.list-row,.branch-row,.drawer) .status-inline{font-size:var(--secondary);font-weight:500}
.ar .status-inline:has(.dot-warn){color:var(--warn)}
.ar .status-inline:has(.dot-ok){color:var(--ok)}
.ar .status-inline:has(.dot-run){color:var(--accent)}
.ar .status-inline:has(.dot-muted,.dot-sent){color:var(--muted)}
.ar .dot-run{box-shadow:0 0 0 3px var(--wash)}
.ar .time-col{color:var(--muted);width:96px;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.ar .chev{color:var(--muted);opacity:.65;width:15px}
.ar .list-row:hover .chev,.ar .branch-row:hover .chev{opacity:1;color:var(--accent)}
.ar .empty-minimal{text-align:center;padding:72px 20px}
.ar .empty-minimal svg{margin:0 auto 16px;color:var(--key)}
.ar .empty-conch-logo{display:grid;place-items:center;width:44px;height:44px;margin:0 auto 16px;color:var(--key)}
.ar .empty-conch-logo svg{width:40px;height:40px;margin:0}
.ar .empty-minimal strong{display:block;font-size:var(--title-size);color:var(--ink);margin-bottom:8px}
.ar .setup-details summary{cursor:pointer}.ar .setup-details:not([open]) .expanded,.ar .setup-details[open] .collapsed{display:none}
.ar .setup-guide{margin-bottom:0}.ar .setup-guide strong{display:block;margin-bottom:4px}.ar .setup-guide-img{display:block;width:100%;max-width:460px;height:auto;margin-top:8px;border-radius:8px;border:1px solid var(--line)}
.ar .setup-banner{padding:12px 16px;border:1px solid var(--line);border-radius:10px;margin-bottom:16px;background:var(--layer);display:flex;flex-direction:column;gap:8px}
.ar .setup-banner.attention{border-color:var(--warn)}
.ar .setup-banner ul{margin:2px 0 4px 18px;padding:0}
.ar .overlay{position:fixed;inset:0;z-index:1000;background:#0b18284a;display:flex;justify-content:flex-end}
.ar .drawer{width:min(510px,100%);height:100%;overflow:auto;overscroll-behavior:contain;background:var(--base);box-shadow:var(--dsw-elevation-prominent,-8px 0 32px #0003);padding:0 26px 20px;display:flex;flex-direction:column;gap:20px;font-size:var(--body-size);overflow-wrap:anywhere}
.ar .drawer>*{flex-shrink:0}
.ar .drawer-head{position:sticky;top:0;background:var(--base);padding-block:18px;border-bottom:1px solid var(--hairline);z-index:2}
.ar .close-btn{--control-pad:7px;border-color:transparent;background:transparent;color:var(--muted)}
.ar .drawer footer,.ar footer.setup-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;margin-top:auto;padding-top:16px;border-top:1px solid var(--line)}
.ar .actions{justify-content:flex-end;width:100%}
.ar .more-actions{flex-basis:100%;text-align:right;color:var(--muted);font-size:var(--secondary)}
.ar .more-actions .row{margin-top:8px;color:var(--ink)}
.ar .fields>button{justify-self:start}
.ar .actions .danger-btn{margin-left:auto}
.ar label{display:flex;flex-direction:column;gap:7px;min-width:0}
.ar .drawer .fields{display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
.ar .detail-intro{display:grid;gap:12px;padding-bottom:18px;border-bottom:1px solid var(--hairline)}
.ar .detail-intro h3,.ar .relay-section h3{font-size:var(--heading);line-height:1.45;margin:0;font-weight:600}
.ar .detail{display:grid;grid-template-columns:104px minmax(0,1fr);gap:12px 16px;margin:0}
.ar .detail dt{font-size:var(--secondary);line-height:22px;color:var(--muted)}
.ar .detail dd{margin:0;white-space:pre-wrap}
.ar .detail-ids{padding:12px 14px;background:var(--layer);border:1px solid var(--hairline);border-radius:8px;font-size:var(--secondary)}
.ar .detail-ids dl{margin-top:12px}
.ar .detail-section{display:grid;gap:6px}.ar .detail-section-label{font-weight:500}
.ar .detail-block{padding:12px 14px;border-radius:9px;background:var(--layer);line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere;font-size:var(--secondary)}
.ar .event-section h2{font-size:var(--title-size)}
.ar .event-row{padding:10px 0;border-top:1px solid var(--hairline)}
.ar .event-row>p:first-child{color:var(--muted)}
.ar .event-row>p:last-of-type{font-size:var(--secondary);margin:8px 0}
.ar .drawer .notice{margin-bottom:0}
.ar .drawer-wide{width:min(820px,100%);padding:0;gap:0;overflow:hidden}
.ar .drawer-wide .drawer-head{padding:16px 22px}
.ar .setup-inline-wrap{flex:1;min-height:380px;display:flex;flex-direction:column}
.ar .setup-shell{display:grid;grid-template-columns:236px minmax(0,1fr);flex:1;min-height:0;overflow:hidden}
.ar .setup-nav{height:auto;min-height:0;border-right:1px solid var(--hairline);background:var(--subtle);padding:14px 12px;display:flex;flex-direction:column;gap:4px;overflow:auto}
.ar .setup-nav-title{font-size:var(--secondary);color:var(--muted);padding:2px 8px 8px;font-weight:500}
.ar .setup-nav-divider{height:1px;flex:none;background:var(--hairline);margin:6px 4px}
.ar .setup-nav-item{flex:none;width:100%;display:flex;align-items:center;justify-content:space-between;gap:4px;text-align:left;padding:8px;border-radius:8px;border:1px solid transparent;background:transparent}
.ar .setup-nav-item.active,.ar .setup-nav-item.active:hover:not(:disabled){background:var(--tint);border-color:transparent;color:var(--key)}
.ar .setup-nav-main{display:flex;flex-direction:column;gap:1px;min-width:0}
.ar .setup-nav-name{display:flex;align-items:center;gap:7px;font-size:var(--body-size);font-weight:500;white-space:nowrap}
.ar .setup-nav-sub{font-size:var(--caption);color:var(--muted);padding-left:30px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ar .setup-nav-foot{margin-top:auto;padding:9px 8px 2px;border-top:1px solid var(--line);font-size:var(--caption);color:var(--muted);line-height:1.6}
.ar .setup-pill,.ar .alias-tag{display:inline-flex;align-items:center;gap:4px;min-height:21px;padding:1px 8px;border-radius:999px;font-size:var(--secondary);line-height:16px;font-weight:500;white-space:nowrap;color:var(--muted);border:1px solid var(--hairline);background:color-mix(in srgb,var(--ink) 4%,transparent)}
.ar .setup-pill.ok{color:var(--ok)}.ar .setup-pill.warn{color:var(--warn)}.ar .setup-pill.bad{color:var(--error)}
.ar .setup-pill:not(.idle){background:color-mix(in srgb,currentColor 9%,transparent);border-color:color-mix(in srgb,currentColor 22%,transparent)}
.ar .setup-nav .setup-pill{font-size:var(--caption);padding:1px 6px;border:none;border-radius:6px;background:transparent}
.ar .setup-pane{display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden;container:setup / inline-size}
.ar .setup-scroll{flex:1;min-height:0;overflow:auto;padding:24px 28px;display:flex;flex-direction:column;gap:22px;overflow-wrap:anywhere}
.ar .setup-scroll>*{flex-shrink:0}
.ar .setup-card{display:flex;flex-direction:column;gap:8px}
.ar .setup-card+.setup-card,.ar .setup-section+.setup-card,.ar .setup-section{padding-top:16px;border-top:1px solid var(--hairline)}
.ar .setup-card-head,.ar .setup-section-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}
.ar .setup-card-head>div:not(.row){flex:1;min-width:160px}
.ar .setup-card-head:has(>div:not(.row))>button{align-self:flex-start}
.ar .setup-card-heading{display:flex;flex-direction:column;gap:2px;min-width:0}
.ar .setup-agent-title{font-size:var(--heading)}
.ar .setup-card-title,.ar .setup-section-title{font-size:16px;font-weight:600;margin:0}
/* 宿主设置和接入面板共享表单，按内容区宽度切换布局。 */
.ar.conch-settings-page{background:transparent}
.ar.conch-settings-page>.setup-pane{flex:1}
.ar .general-settings{gap:20px;--control-height:30px;--control-pad:10px}
.ar .settings-heading,.ar .settings-footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 12px}
.ar .project-links{--control-height:28px;--control-pad:8px;gap:2px}
.ar .project-links a{border:0;border-radius:6px}
.ar .settings-hint,.ar .cleanup-setting-help,.ar .alias-file{font-size:var(--caption);line-height:18px;color:var(--muted);margin:0}
.ar .settings-footer{padding-top:4px}
.ar .settings-footer>.row{margin-left:auto;gap:6px}
.ar .alias-file{min-width:0;max-width:100%}
.ar .alias-file summary{width:fit-content}
.ar .alias-file summary:hover{color:var(--ink)}
.ar .alias-file .mono{display:block;margin-top:6px;user-select:all}
.ar .cleanup-settings{border:1px solid var(--hairline);border-radius:10px;background:color-mix(in srgb,var(--ink) 2%,transparent);padding-inline:14px}
.ar .cleanup-setting-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:14px;padding-block:12px}
.ar .cleanup-setting-row+.cleanup-setting-row{border-top:1px solid var(--hairline)}
.ar .cleanup-setting-copy{display:grid;gap:2px}
.ar .cleanup-setting-title{font-size:var(--secondary);font-weight:550;line-height:20px}
.ar .cleanup-setting-row select{width:86px;height:var(--control-height);font-size:var(--secondary);cursor:pointer}
.ar .cleanup-setting-row input[role=switch]{appearance:none;display:grid;align-items:center;width:34px;height:20px;border:1px solid transparent;border-radius:10px;background:color-mix(in srgb,var(--muted) 58%,transparent);padding:2px;cursor:pointer}
.ar .cleanup-setting-row input[role=switch]::before{content:"";width:14px;height:14px;border-radius:50%;background:white;box-shadow:0 1px 3px #0002}
.ar .cleanup-setting-row input[role=switch]:checked{background:var(--key)}
.ar .cleanup-setting-row input[role=switch]:checked::before{justify-self:end;background:light-dark(white,#0a2425)}
.ar .cleanup-setting-row :disabled{opacity:.55;cursor:not-allowed}
@media(forced-colors:active){
  .ar .cleanup-setting-row input[role=switch]{appearance:auto}
  .ar .cleanup-setting-row input[role=switch]::before{content:none}
}
.ar .setup-section{display:flex;flex-direction:column;gap:10px}
.ar footer.setup-actions{padding:14px 24px;justify-content:space-between;background:var(--layer);flex-shrink:0}
.ar .setup-actions-right{margin-left:auto}
.ar .setup-jump{color:var(--warn);background:transparent}
.ar .setup-jump.subtle{color:var(--accent)}
.ar .setup-skill-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.ar .setup-skill-card{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--base);transition:border-color .12s,background .12s}
.ar .setup-skill-card.checked{border-color:color-mix(in srgb,var(--key) 26%,var(--line));background:color-mix(in srgb,var(--key) 4%,var(--layer))}
.ar .setup-skill-card.disabled{opacity:.58}
.ar .setup-skill-check{display:flex;flex-direction:row;align-items:flex-start;gap:8px;cursor:pointer}
.ar .setup-skill-check input{margin-top:3px;flex-shrink:0}
.ar .setup-skill-meta{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.ar .setup-skill-name{font-size:var(--body-size);font-weight:500;word-break:break-word}
.ar .setup-skill-desc{font-size:var(--secondary);color:var(--muted);line-height:1.5}
.ar .setup-skill-tags{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-left:22px}
.ar .setup-dist-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.ar .setup-dist-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:46px;padding:8px 10px;border:1px solid var(--hairline);border-radius:10px;background:var(--layer)}
.ar .setup-dist-row>.row{flex-wrap:nowrap;min-width:0}
.ar .setup-dist-row>.row>.small,.ar .setup-dist-copy{min-width:0;overflow:hidden}
.ar .setup-dist-row>.row>.small{text-overflow:ellipsis;white-space:nowrap;font-size:var(--secondary)}
.ar .setup-dist-copy{display:flex;flex-direction:column;gap:1px}
.ar .setup-dist-name{font-size:var(--secondary);font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ar .setup-dist-sub{font-size:var(--caption);color:var(--muted);line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ar .setup-wb-skills-bar{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:9px 12px;border:1px solid var(--hairline);border-radius:10px;background:var(--subtle)}
.ar .setup-wb-skills-bar>button{--control-height:28px;--control-pad:10px;--control-font:var(--caption)}
.ar .setup-dist-row>button{--control-height:28px;--control-pad:10px;--control-font:var(--caption)}
.ar .setup-check-row{display:flex;align-items:flex-start;gap:8px;font-size:var(--secondary);padding:6px 0;border-top:1px solid color-mix(in srgb,var(--line) 65%,transparent)}
.ar .setup-check-row:first-of-type{border-top:0}
.ar .setup-sandbox-row{display:flex;flex-direction:row;align-items:flex-start;gap:8px;cursor:pointer;padding-top:8px;border-top:1px solid var(--line)}
.ar .setup-sandbox-row input{margin-top:3px;flex-shrink:0}
.ar .setup-actions-left,.ar .setup-actions-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}

.ar .danger-btn{color:var(--dsw-alias-state-error-primary,#f28b82)}
.ar .setup-mode-current{color:var(--accent);background:var(--wash);border-color:color-mix(in srgb,var(--accent) 28%,var(--hairline))}
.ar .setup-mode-switch{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.ar .setup-mode-option{display:flex;height:auto;white-space:normal;overflow-wrap:anywhere;flex-direction:column;align-items:flex-start;gap:4px;min-height:68px;text-align:left;padding:11px 13px;border:1px solid var(--hairline);border-radius:10px;background:var(--layer);transition:border-color .12s,background .12s,box-shadow .12s}
.ar .setup-mode-option:disabled{opacity:.8}
.ar .setup-mode-option:hover:not(:disabled){border-color:color-mix(in srgb,var(--accent) 42%,var(--hairline));background:var(--hover)}
.ar .setup-mode-option.active{border-color:color-mix(in srgb,var(--accent) 68%,var(--hairline));background:var(--wash);box-shadow:inset 3px 0 0 var(--accent)}
.ar .setup-mode-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:var(--secondary);font-weight:600;line-height:20px}
.ar .setup-mode-desc{font-size:var(--caption);color:var(--muted);line-height:18px}
.ar .setup-recommended{display:inline-flex;align-items:center;font-size:var(--caption);font-weight:500;line-height:18px;padding:0 6px;border-radius:9px;background:var(--tint);color:var(--key)}
.ar .setup-cli-status .setup-card-head{align-items:center}
.ar .setup-install-help,.ar .setup-install-progress{display:grid;gap:6px;min-width:0;font-size:var(--secondary)}
.ar .setup-install-help a{color:var(--key);text-underline-offset:3px}
.ar .setup-install-help .setup-cmd-row{margin:6px 0}
.ar .setup-install-progress .row{justify-content:space-between;font-variant-numeric:tabular-nums;color:var(--key)}
.ar .setup-install-track{width:100%;height:6px;accent-color:var(--key)}
.ar .setup-cmd-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ar .setup-cmd-code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;padding:6px 10px;border-radius:8px;border:1px solid var(--line);background:var(--subtle);user-select:all;overflow-wrap:anywhere;white-space:pre-wrap}
.ar .setup-cli-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
@media(max-width:720px){.ar header{padding:18px 16px;align-items:flex-start}.ar .body{padding:16px}.ar .drawer{padding:20px}.ar .drawer-wide{padding:0}.ar .setup-shell{grid-template-columns:1fr}.ar .setup-nav{flex-direction:row;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l2,#393939);padding:10px 14px;overflow-x:auto}.ar .setup-nav-title,.ar .setup-nav-sub,.ar .setup-nav-foot,.ar .setup-nav-divider{display:none}.ar .setup-nav-item{width:auto;flex-shrink:0}.ar .setup-skill-grid,.ar .setup-dist-grid,.ar .setup-mode-switch,.ar .setup-cli-grid{grid-template-columns:1fr}.ar .setup-scroll{padding:14px 16px}.ar .drawer-wide footer.setup-actions{padding:10px 16px}.ar .detail{grid-template-columns:90px minmax(0,1fr)}}

.ar .alias-editor-list{min-width:0}
.ar .alias-editor-row{display:grid;grid-template-columns:120px clamp(96px,21%,140px) minmax(0,1fr);gap:6px 12px;align-items:center;padding-block:7px;border-bottom:1px solid var(--hairline)}
.ar .alias-head{font-size:var(--caption);line-height:18px;color:var(--muted);font-weight:500}
.ar .alias-head>span:last-child{padding-left:4px}
.ar .alias-agent-name{gap:7px;font-size:var(--secondary);font-weight:500}
.ar .alias-agent-name .agent-mark{width:20px;height:20px}
.ar .alias-editor-row .error{grid-column:2/-1}
.ar .alias-editor-row .alias-display-input{height:32px;padding:0 8px;font-size:var(--secondary);border-color:var(--hairline);background:color-mix(in srgb,var(--ink) 4%,transparent)}
.ar .alias-editor-row .alias-display-input:hover{border-color:var(--line)}
.ar .alias-preview,.ar .alias-entry{display:flex;align-items:center;gap:5px;min-width:0;width:100%;height:32px;border-radius:7px;font-size:var(--secondary)}
.ar .alias-preview{border:0;background:transparent;padding:0 4px}
.ar .alias-editor-row:last-child{border-bottom:0}
.ar .alias-preview>svg{margin-left:auto;color:var(--muted)}
.ar .alias-chip{min-width:0;max-width:142px;padding:2px 7px;border-radius:6px;background:color-mix(in srgb,var(--ink) 6%,transparent);color:var(--ink);font-size:var(--caption);line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ar .alias-more,.ar .alias-count{flex:none;font-size:var(--caption);color:var(--muted);font-variant-numeric:tabular-nums}
.ar .alias-more{color:var(--key);font-weight:500}
.ar .alias-entry{border:1px solid var(--line);padding:0 2px 0 8px}
.ar .alias-entry:focus-within{border-color:var(--accent);box-shadow:0 0 0 2px var(--wash)}
.ar .alias-entry button{--control-pad:5px}
.ar .alias-entry svg{transform:rotate(180deg)}
.ar .alias-entry input.alias-list-input{flex:1;min-width:0;height:30px;border:0;outline:0;background:none;padding:0;font-size:var(--secondary)}
.ar .alias-tags{grid-column:2/-1;display:flex;flex-wrap:wrap;align-items:center;gap:6px;max-height:100px;overflow:auto;padding:8px;border-radius:8px;background:color-mix(in srgb,var(--ink) 2.5%,transparent)}
.ar .alias-tag{height:auto;min-height:24px;max-width:100%;padding:1px 2px 1px 8px;white-space:normal;overflow-wrap:anywhere;color:var(--ink)}
.ar .alias-tag button{display:grid;place-items:center;flex:none;border:0;border-radius:50%;padding:0;width:19px;height:19px;background:transparent;color:var(--muted)}
.ar .alias-tag button:hover:not(:disabled){color:var(--error);background:color-mix(in srgb,currentColor 10%,transparent)}
@container setup (max-width:650px){
  .ar .setup-skill-grid,.ar .setup-dist-grid{grid-template-columns:1fr}
  .ar .general-settings{padding:14px 16px}
  .ar .alias-editor-row{grid-template-columns:114px 100px minmax(0,1fr);column-gap:10px}
}
@container setup (max-width:499px){
  .ar .setup-mode-switch,.ar .setup-cli-grid{grid-template-columns:1fr}
  .ar .alias-editor-row{grid-template-columns:114px minmax(0,1fr);row-gap:3px}
  .ar .alias-preview,.ar .alias-entry,.ar .alias-tags{grid-column:2/-1}
  .ar .alias-preview{padding-inline:0}
  .ar .alias-head{display:none}
}
@container setup (max-width:379px){
  .ar .alias-preview,.ar .alias-entry,.ar .alias-tags,.ar .alias-editor-row .error{grid-column:1/-1}
  .ar .cleanup-settings{padding-inline:10px}
  .ar .cleanup-setting-row{gap:8px}
  .ar .general-settings{--control-pad:8px}
}
@container setup (max-width:299px){
  .ar .alias-editor-row{grid-template-columns:minmax(0,1fr)}
  .ar .project-links{--control-pad:4px}
}
@container conch (max-width:850px){
  .ar .topbar-left{display:contents}
  .ar .tabs{order:1;width:100%}
  .ar .tab-btn{height:42px}
  .ar .topbar-actions{min-height:52px}
  .ar .body{padding-block:16px}
}
@container conch (max-width:720px){
  .ar .setup-shell{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
  .ar .setup-nav{flex-direction:row;border-right:0;border-bottom:1px solid var(--line);padding:8px;overflow-x:auto}
  .ar .setup-nav-title,.ar .setup-nav-sub,.ar .setup-nav-foot,.ar .setup-nav-divider,.ar .setup-nav .setup-pill{display:none}
  .ar .setup-nav-item{width:auto;flex:none;padding:5px 8px}
  .ar .setup-scroll,.ar footer.setup-actions{padding:14px 16px}
  .ar .time-col,.ar .clear-filter:disabled{display:none}
  .ar .row-right,.ar .row-left,.ar .toolbar>.row{gap:8px}
  .ar .toolbar .clear-filter{order:0}
  .ar .list-row,.ar .list-head,.ar .branch-row{padding-inline:12px;gap:8px}
}
@container conch (max-width:540px){
  .ar .topbar-actions{gap:4px;--control-pad:7px}
  .ar .filter-pill{padding-inline:8px}
  .ar .list-head{display:none}
  .ar .row-left{display:grid;grid-template-columns:minmax(0,1fr);gap:3px}
  .ar .agent-col{width:auto}
  .ar .agent-mark{width:19px;height:19px}
  .ar .row-right{gap:0}
  .ar .drawer:not(.drawer-wide){padding-inline:16px}
  .ar .detail{grid-template-columns:80px minmax(0,1fr)}
}
@container conch (max-width:460px){
  .ar .topbar{column-gap:6px}
  .ar .topbar-actions :is(.btn-star,.btn-feedback,.btn-subtle){--control-font:0px;width:30px;gap:0}
  .ar .topbar-actions{--control-pad:5px}
  .ar .setup-nav{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px}
  .ar .setup-nav-name{font-size:var(--caption);gap:4px}
  .ar .setup-nav-item{padding:5px 2px;justify-content:center}
  .ar .setup-nav .agent-mark{display:none}
  .ar .setup-scroll{padding:12px}
}
.ar .relay-history .filter-pill span{margin-left:7px;font-variant-numeric:tabular-nums;font-weight:500;font-size:var(--caption);opacity:.86}
.ar .relay-grid{display:grid;grid-template-columns:minmax(0,1fr) 258px 110px 96px 16px;gap:14px;align-items:center;text-align:left}
.ar .relay-grid.list-head span:nth-child(4),.ar .relay-grid time{text-align:right}
.ar .relay-grid time,.ar .relay-event time{color:var(--muted);font-size:var(--caption);font-variant-numeric:tabular-nums;white-space:nowrap}
.ar .relay-task-cell{display:flex;flex-direction:column;gap:3px;min-width:0}
.ar .relay-task-cell .row-title{display:block;min-width:0;line-height:19px;font-size:var(--relay-title-size);font-weight:500}
.ar .relay-row-meta{display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden;color:var(--muted);font-size:var(--meta-size);line-height:18px;white-space:nowrap}
.ar .relay-kind{flex:none}
.ar .relay-context{min-width:0;overflow:hidden;text-overflow:ellipsis}
.ar .relay-context::before{content:"·";margin-right:8px}
.ar .relay-session{flex:none;color:var(--muted);font-variant-numeric:tabular-nums}
.ar .relay-session::before{content:"·";margin-right:8px}
.ar .agent-direction{font-size:var(--secondary);font-weight:500}
.ar .relay-grid .agent-direction{display:grid;grid-template-columns:106px 18px minmax(0,1fr);gap:8px;align-items:center}
.ar .agent-direction>svg{color:var(--muted)}
.ar .agent-direction .agent-mark{width:20px;height:20px}
.ar .relay-destinations{display:inline-flex;gap:6px;align-items:center}
.ar .relay-grid .relay-destinations:has(.agent-endpoint:nth-child(2)) .relay-target{display:none}
.ar .relay-grid .status-inline,.ar .relay-drawer .status-inline{width:max-content}
.ar .dot-sent{background:transparent;box-shadow:inset 0 0 0 1.5px var(--muted)}
.ar .relay-group:not(:last-child),.ar .branch-row:not(:last-child){border-bottom:1px solid var(--hairline)}
.ar .relay-parent{position:relative}
.ar .relay-parent .relay-toggle{position:absolute;left:7px;top:50%;transform:translateY(-50%);width:28px;height:30px;padding:0;border:0;background:transparent;color:var(--key)}
.ar .relay-parent .relay-toggle:hover{background:var(--tint)}
.ar .relay-parent:has([aria-expanded=true]){background:var(--tint)}
.ar .relay-parent .relay-grid{padding-left:40px}
.ar .relay-parent .relay-kind{color:var(--key)}
.ar .relay-parent .row-title{font-size:var(--relay-parent-size);font-weight:600;line-height:20px}
.ar .relay-parent .relay-row-meta{font-size:var(--secondary);line-height:19px}
.ar .branch-list{--step:20px;padding-left:21px;background:var(--subtle)}
.ar .branch-row{--indent:0px;position:relative;min-height:52px;padding-left:calc(24px + var(--indent));padding-block:10px}
.ar .branch-list [data-depth="1"]{--indent:calc(1 * var(--step))}
.ar .branch-list [data-depth="2"]{--indent:calc(2 * var(--step))}
.ar .branch-list [data-depth="3"]{--indent:calc(3 * var(--step))}
.ar .branch-row .row-title{font-size:var(--relay-title-size);font-weight:500;line-height:19px}
.ar .branch-row::before{content:"";position:absolute;left:var(--indent);top:0;width:14px;height:50%;border:solid var(--line);border-width:0 0 1px 1px;border-radius:0 0 0 6px}
.ar .branch-guide{position:absolute;inset:0 auto 0 0;width:1px;background:var(--line)}
.ar .branch-guide:not([data-depth="0"]){left:var(--indent)}
.ar .relay-pagination{position:sticky;bottom:0;z-index:1;border-top:1px solid var(--hairline);display:flex;align-items:center;justify-content:space-between;gap:8px 16px;flex-wrap:wrap;padding:12px 0;background:var(--base);font-variant-numeric:tabular-nums}
.ar .relay-pagination select{width:auto;height:32px;line-height:20px;font-size:var(--secondary);cursor:pointer}
.ar .relay-pagination select:disabled{cursor:default;opacity:.6}
.ar .relay-page-controls{margin-left:auto}
.ar .relay-drawer{gap:0}
.ar .relay-section{padding:18px 0;display:flex;flex-direction:column;gap:10px;border-bottom:1px solid var(--hairline)}
.ar .relay-section p{margin:0;font-size:var(--body-size);line-height:1.75;white-space:pre-wrap}
.ar .relay-section>strong{font-size:var(--secondary);color:var(--muted);font-weight:500}
.ar .relay-description{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px}
.ar .relay-stages{display:flex;flex-wrap:wrap;gap:12px;padding:14px 16px;background:var(--layer);border-radius:10px;margin-top:6px}
.ar .relay-stages>div{display:grid;gap:4px;flex:1}
.ar .relay-stages>div+div{border-left:1px solid var(--hairline);padding-left:14px}
.ar .relay-drawer .detail-ids dd{font-size:var(--secondary)}
.ar .relay-section p{color:var(--ink)}
.ar .relay-section.result{border-left:3px solid var(--key);background:var(--tint);padding:14px 18px;margin-block:16px;border-radius:0 10px 10px 0;border-bottom:0}
.ar .relay-section.result>strong{color:var(--key)}
.ar .relay-trace{border-bottom:1px solid var(--hairline)}
.ar .relay-trace summary{padding:16px 0}
.ar :is(.relay-trace,.detail-ids) summary{display:flex;align-items:center;gap:7px;list-style:none}
.ar :is(.relay-trace,.detail-ids) summary::-webkit-details-marker{display:none}
.ar .relay-trace summary span{margin-left:auto;color:var(--muted);font-size:var(--secondary)}
.ar :is(.relay-trace,.detail-ids)[open] summary>svg{transform:rotate(90deg)}
.ar .relay-event{display:grid;grid-template-columns:61px minmax(0,1fr);position:relative;padding:5px 0 12px}
.ar .relay-event:before{position:absolute;left:45px;top:11px;width:7px;height:7px;background:var(--muted);border-radius:50%;content:""}
.ar .relay-event:not(:last-child):after{position:absolute;top:21px;bottom:-8px;left:48px;background:var(--line);width:1px;content:""}
.ar .relay-event.current:before{background:var(--accent)}
.ar .relay-event.current time{color:var(--accent)}
.ar .event-caption{font-size:var(--secondary);margin-top:2px}
.ar .relay-drawer .detail-ids{margin:16px 0}
@container conch (max-width:960px){
  .ar .relay-grid{grid-template-columns:minmax(0,1fr) 224px 104px 83px 12px;gap:8px;padding-right:14px}
  .ar .relay-grid .agent-direction{grid-template-columns:99px 16px minmax(0,1fr);gap:4px;font-size:var(--secondary)}
  .ar .relay-grid .agent-endpoint{gap:5px}
  .ar .relay-grid time{font-size:var(--caption)}
}
@container conch (max-width:740px){
  .ar .relay-grid{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"task state" "route time";gap:6px 4px;padding-block:12px}
  .ar .relay-grid .relay-task-cell{grid-area:task}
  .ar .relay-grid .agent-direction{grid-area:route;display:flex;gap:6px;flex-wrap:wrap}
  .ar .relay-grid .status-inline{grid-area:state;justify-self:end}
  .ar .relay-grid time{grid-area:time}
  .ar .relay-grid.list-head,.ar .relay-grid .chev,.ar .relay-history .toolbar>.small{display:none}
  .ar .relay-history .filter-pills{display:flex;gap:1px;width:100%;justify-content:space-between}
  .ar .relay-history .filter-pill{flex:1;padding:0 3px;white-space:nowrap}
  .ar .relay-grid .relay-row-meta:has(.relay-kind:only-child){display:none}
}
@container conch (max-width:540px){
  .ar .relay-pagination{padding-block:8px}
  .ar .relay-pagination>.row{width:100%;justify-content:space-between;gap:4px}
  .ar .relay-page-controls{--control-pad:7px}
}
@container conch (max-width:480px){
  .ar .relay-history .filter-pill span{display:none}
  .ar .relay-history .filter-pill{font-size:var(--secondary)}
  .ar .relay-row-meta{font-size:var(--caption)}
  .ar .relay-parent .row-title{font-size:14px;line-height:20px}
  .ar .relay-parent .relay-row-meta{font-size:var(--secondary)}
  .ar .relay-grid .agent-direction{font-size:var(--caption);gap:4px}
  .ar .relay-grid .agent-mark{width:17px;height:17px}
  .ar .relay-grid .agent-endpoint{gap:3px}
  .ar .relay-stages{gap:8px;padding:12px}
  .ar .relay-drawer .agent-direction,.ar .relay-drawer .relay-destinations{flex-wrap:wrap;white-space:normal;font-size:var(--secondary)}
  .ar .relay-stages>div+div{padding-left:8px}
  .ar .branch-list{--step:12px;padding-left:14px}
  .ar .branch-row{padding-left:calc(16px + var(--indent))}
  .ar .branch-row::before{width:10px}
  .ar .relay-grid .row-title{font-size:var(--relay-title-size)}
  .ar .relay-parent .relay-grid .row-title{font-size:var(--relay-parent-size);font-weight:600}
  .ar .relay-page-controls{--control-font:var(--caption)}
  .ar .relay-pagination select{font-size:var(--caption)}
  .ar .tabs{gap:15px}
  .ar .agent-col{font-size:var(--secondary)}
}
@container conch (max-width:370px){
  .ar .topbar-actions{gap:2px}
  .ar .relay-grid .agent-endpoint .agent-label,.ar .relay-grid .relay-target{display:none}
  .ar .relay-grid .agent-mark{width:20px;height:20px}
  .ar .setup-nav-name{font-size:var(--caption)}
}
@media (prefers-reduced-motion:no-preference){
  .ar .drawer{animation:conch-enter .16s ease-out}
  @keyframes conch-enter{from{opacity:.6;transform:translateX(12px)}}
}

`;
