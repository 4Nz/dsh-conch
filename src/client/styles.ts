export const panelCss = `
.ar{height:100%;min-height:0;overflow:auto;background:var(--dsw-alias-bg-base,#141414);color:var(--dsw-alias-label-primary,#eee);font-family:inherit;font-size:14px;line-height:1.55;color-scheme:inherit}
.ar *{box-sizing:border-box}.ar button,.ar input,.ar select{font:inherit;color:inherit}.ar button{cursor:pointer}.ar button:disabled{cursor:not-allowed;opacity:.45}
.ar button,.ar input,.ar select{border:1px solid var(--dsw-alias-border-l2,#49494d);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,#202020);padding:7px 11px}
.ar button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,#333)}.ar :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#a4b7ff);outline-offset:3px}
.ar .primary{background:var(--dsw-alias-button-ghost-active-fill,#4b4b51);border-color:var(--dsw-alias-button-ghost-active-border,#74747d)}
.ar .muted{color:var(--dsw-alias-label-secondary,#aaa)}.ar .small{font-size:12px}.ar header{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:26px 28px 18px;border-bottom:1px solid var(--dsw-alias-border-l2,#393939)}
.ar h1{font-size:20px;margin:0 0 4px;font-weight:600}.ar h2{font-size:18px;margin:0}.ar p{margin:6px 0}.ar .body{padding:20px 28px}.ar .row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.ar .between{justify-content:space-between}.ar .notice{padding:10px 14px;border:1px solid var(--dsw-alias-border-l2,#393939);border-radius:8px;margin-bottom:20px;background:var(--dsw-alias-bg-layer-1,#202020)}
.ar .filters{margin:18px 0}.ar .filters select{min-width:124px}.ar .table-wrap{overflow:auto;border:1px solid var(--dsw-alias-border-l2,#393939);border-radius:10px}.ar table{border-collapse:collapse;width:100%;min-width:1290px;text-align:left}.ar th{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#aaa);background:var(--dsw-alias-bg-layer-1,#202020);white-space:nowrap}.ar th,.ar td{padding:14px 16px;border-bottom:1px solid var(--dsw-alias-border-l2,#393939);vertical-align:middle}.ar tbody tr:last-child td{border-bottom:0}.ar tbody tr:hover{background:var(--dsw-alias-interactive-bg-hover,#292929)}
.ar .link{background:transparent;border:0;padding:0;text-align:left;color:inherit}.ar .title{font-weight:500;max-width:270px;line-height:1.5}.ar .path{max-width:250px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:3px}.ar .badge{display:inline-flex;padding:3px 8px;border-radius:5px;font-size:12px;font-weight:500;white-space:nowrap;border-color:transparent}.ar .good{color:var(--dsw-alias-state-business-primary,#a4b7ff)}.ar .bad{color:var(--dsw-alias-state-error-primary,#f28b82)}.ar .warn{color:var(--dsw-alias-state-warn-label,#e8bd75)}.ar .actions{display:flex;gap:8px;flex-wrap:nowrap;white-space:nowrap}.ar .actions button{font-size:12px;padding:4px 8px}.ar .empty{text-align:center;padding:60px 20px}.ar .empty strong{display:block;margin-bottom:8px}
.ar .setup-details summary{cursor:pointer}.ar .setup-details:not([open]) .expanded,.ar .setup-details[open] .collapsed{display:none}.ar .drawer footer.setup-actions{position:sticky;bottom:0;background:var(--dsw-alias-bg-base,#181818);padding:10px 0;flex-wrap:wrap}
.ar .setup-guide{margin-bottom:0}.ar .setup-guide strong{display:block;margin-bottom:4px}.ar .setup-guide-img{display:block;width:100%;max-width:460px;height:auto;margin-top:8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#393939)}
.ar .setup-banner{padding:12px 16px;border:1px solid var(--dsw-alias-border-l2,#49494d);border-radius:10px;margin-bottom:18px;background:var(--dsw-alias-bg-layer-1,#202020);display:flex;flex-direction:column;gap:8px}
.ar .setup-banner.attention{border-color:var(--dsw-alias-state-warn-label,#e8bd75)}
.ar .setup-banner ul{margin:2px 0 4px 18px;padding:0}
.ar .overlay{position:fixed;inset:0;z-index:1000;background:#0007;display:flex;justify-content:flex-end}.ar .drawer{width:min(520px,100%);height:100%;overflow:auto;background:var(--dsw-alias-bg-base,#181818);box-shadow:var(--dsw-elevation-prominent,-8px 0 32px #0004);padding:24px;display:flex;flex-direction:column;gap:20px}.ar .drawer footer{display:flex;justify-content:flex-end;gap:10px;margin-top:auto;padding-top:20px;border-top:1px solid var(--dsw-alias-border-l2,#393939)}.ar label{display:flex;flex-direction:column;gap:7px}.ar .drawer .fields{display:grid;gap:14px}.ar .detail{display:grid;grid-template-columns:110px minmax(0,1fr);gap:14px}.ar .detail dt{color:var(--dsw-alias-label-secondary,#aaa)}.ar .detail dd{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}.ar .error{color:var(--dsw-alias-state-error-primary,#f28b82)}
.ar select{appearance:none;padding:8px 36px 8px 13px;background-image:linear-gradient(45deg,transparent 50%,var(--dsw-alias-label-secondary,#aaa) 50%),linear-gradient(135deg,var(--dsw-alias-label-secondary,#aaa) 50%,transparent 50%);background-position:calc(100% - 17px) 50%,calc(100% - 13px) 50%;background-size:4px 4px;background-repeat:no-repeat}
.ar .agent-stack{display:flex;align-items:center;gap:8px;white-space:nowrap}.ar .agent-label{font-weight:600;font-size:13px;letter-spacing:.1px}.ar .type-label{font-size:11px;color:var(--dsw-alias-label-secondary,#aaa);padding:1px 6px;border:1px solid var(--dsw-alias-border-l2,#393939);border-radius:4px;white-space:nowrap}
.ar .state-active{color:var(--dsw-alias-state-business-primary,#a4b7ff);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#a4b7ff) 12%,transparent)}.ar .state-paused{color:var(--dsw-alias-state-warn-label,#e8bd75);background:color-mix(in srgb,var(--dsw-alias-state-warn-label,#e8bd75) 10%,transparent)}.ar .state-ended{color:var(--dsw-alias-label-secondary,#aaa);background:var(--dsw-alias-bg-layer-1,#252525)}
.ar .subscription-state{white-space:nowrap}.ar .frequency-cell{white-space:nowrap}.ar .start-time{font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--dsw-alias-label-secondary,#aaa)}.ar .expiry{white-space:nowrap}.ar .message-cell{min-width:100px}
.ar .drawer select{width:100%;min-height:40px}.ar .drawer option{background:var(--dsw-alias-bg-layer-1,#202020);color:var(--dsw-alias-label-primary,#eee)}
.ar .drawer-wide{width:min(820px,100%);padding:0;gap:0;overflow:hidden}
.ar .drawer-wide .drawer-head{padding:16px 22px;border-bottom:1px solid var(--dsw-alias-border-l2,#393939);background:var(--dsw-alias-bg-layer-1,#1e1e1e);flex-shrink:0}
.ar .setup-shell{display:grid;grid-template-columns:224px minmax(0,1fr);flex:1;min-height:0;overflow:hidden}
.ar .setup-nav{border-right:1px solid var(--dsw-alias-border-l2,#393939);background:var(--dsw-alias-bg-layer-1,#1b1b1c);padding:14px 12px;display:flex;flex-direction:column;gap:6px;overflow:auto}
.ar .setup-nav-title{font-size:12px;color:var(--dsw-alias-label-secondary,#aaa);padding:2px 8px 6px;font-weight:500}
.ar .setup-nav-divider{height:1px;background:var(--dsw-alias-border-l2,#393939);margin:6px 4px}
.ar .setup-nav-item{width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;padding:9px 10px;border-radius:10px;border:1px solid transparent;background:transparent;transition:background .12s,border-color .12s}
.ar .setup-nav-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,#2a2a2d)}
.ar .setup-nav-item.active{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#a4b7ff) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#a4b7ff) 42%,transparent)}
.ar .setup-nav-main{display:flex;flex-direction:column;gap:2px;min-width:0}
.ar .setup-nav-name{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ar .setup-nav-sub{font-size:11px;color:var(--dsw-alias-label-secondary,#aaa);padding-left:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ar .setup-nav-foot{margin-top:auto;padding:12px 8px 2px;border-top:1px solid var(--dsw-alias-border-l2,#393939);font-size:11px;color:var(--dsw-alias-label-secondary,#aaa);line-height:1.5}
.ar .setup-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0;display:inline-block}
.ar .setup-dot.ok{background:var(--dsw-alias-state-business-primary,#a4b7ff)}
.ar .setup-dot.warn{background:var(--dsw-alias-state-warn-label,#e8bd75)}
.ar .setup-dot.bad{background:var(--dsw-alias-state-error-primary,#f28b82)}
.ar .setup-dot.idle{background:var(--dsw-alias-label-secondary,#888);opacity:.5}
.ar .setup-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500;white-space:nowrap;border:1px solid transparent}
.ar .setup-pill.ok{color:var(--dsw-alias-state-business-primary,#a4b7ff);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#a4b7ff) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#a4b7ff) 28%,transparent)}
.ar .setup-pill.warn{color:var(--dsw-alias-state-warn-label,#e8bd75);background:color-mix(in srgb,var(--dsw-alias-state-warn-label,#e8bd75) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-label,#e8bd75) 30%,transparent)}
.ar .setup-pill.bad{color:var(--dsw-alias-state-error-primary,#f28b82);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f28b82) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f28b82) 30%,transparent)}
.ar .setup-pill.idle{color:var(--dsw-alias-label-secondary,#aaa);background:var(--dsw-alias-bg-layer-1,#262629);border-color:var(--dsw-alias-border-l2,#393939)}
.ar .setup-pane{display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden}
.ar .setup-scroll{flex:1;min-height:0;overflow:auto;padding:18px 22px;display:flex;flex-direction:column;gap:14px}
.ar .setup-card{padding:14px 16px;border:1px solid var(--dsw-alias-border-l2,#393939);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#202022);display:flex;flex-direction:column;gap:8px}
.ar .setup-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.ar .setup-card-title{font-size:13px;font-weight:600;margin:0}
.ar .setup-section{display:flex;flex-direction:column;gap:8px}
.ar .setup-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.ar .setup-section-title{font-size:13px;font-weight:600}
.ar .setup-skill-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.ar .setup-skill-card{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,#393939);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#202022);transition:border-color .12s,background .12s}
.ar .setup-skill-card.checked{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#a4b7ff) 44%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#a4b7ff) 9%,transparent)}
.ar .setup-skill-card.disabled{opacity:.58}
.ar .setup-skill-check{display:flex;flex-direction:row;align-items:flex-start;gap:8px;cursor:pointer}
.ar .setup-skill-check input{margin-top:3px;flex-shrink:0}
.ar .setup-skill-meta{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.ar .setup-skill-name{font-size:12px;font-weight:600;word-break:break-word}
.ar .setup-skill-desc{font-size:11px;color:var(--dsw-alias-label-secondary,#aaa);line-height:1.4}
.ar .setup-skill-tags{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-left:22px}
.ar .setup-jump{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-label,#e8bd75) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-label,#e8bd75) 14%,transparent);color:var(--dsw-alias-state-warn-label,#e8bd75)}
.ar .setup-jump.subtle{border-color:var(--dsw-alias-border-l2,#49494d);background:transparent;color:var(--dsw-alias-label-secondary,#aaa)}
.ar .setup-dist-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.ar .setup-dist-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 12px;border:1px solid var(--dsw-alias-border-l2,#393939);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#202022)}
.ar .setup-dist-row button{font-size:12px;padding:4px 10px}
.ar .setup-check-row{display:flex;align-items:flex-start;gap:8px;font-size:12px;padding:6px 0;border-top:1px solid color-mix(in srgb,var(--dsw-alias-border-l2,#393939) 65%,transparent)}
.ar .setup-check-row:first-of-type{border-top:0}
.ar .setup-sandbox-row{display:flex;flex-direction:row;align-items:flex-start;gap:8px;cursor:pointer;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2,#393939)}
.ar .setup-sandbox-row input{margin-top:3px;flex-shrink:0}
.ar .drawer-wide footer.setup-actions{margin-top:0;padding:12px 22px;border-top:1px solid var(--dsw-alias-border-l2,#393939);background:var(--dsw-alias-bg-layer-1,#1e1e1e);display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;flex-shrink:0}
.ar .setup-actions-left,.ar .setup-actions-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ar .danger-btn{color:var(--dsw-alias-state-error-primary,#f28b82)}
.ar .setup-mode-switch{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.ar .setup-mode-option{display:flex;flex-direction:column;align-items:flex-start;gap:3px;text-align:left;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,#393939);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#202022);transition:border-color .12s,background .12s}
.ar .setup-mode-option.active{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#a4b7ff) 52%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#a4b7ff) 14%,transparent)}
.ar .setup-mode-title{font-size:13px;font-weight:600}
.ar .setup-mode-desc{font-size:11px;color:var(--dsw-alias-label-secondary,#aaa);line-height:1.4}
.ar .setup-cmd-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ar .setup-cmd-code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;padding:6px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#393939);background:var(--dsw-alias-bg-base,#141414);user-select:all}
.ar .setup-cli-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
@media(max-width:720px){.ar header{padding:18px 16px;align-items:flex-start}.ar .body{padding:16px}.ar .drawer{padding:20px}.ar .drawer-wide{padding:0}.ar .setup-shell{grid-template-columns:1fr}.ar .setup-nav{flex-direction:row;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l2,#393939);padding:10px 14px;overflow-x:auto}.ar .setup-nav-title,.ar .setup-nav-sub,.ar .setup-nav-foot,.ar .setup-nav-divider{display:none}.ar .setup-nav-item{width:auto;flex-shrink:0}.ar .setup-skill-grid,.ar .setup-dist-grid,.ar .setup-mode-switch,.ar .setup-cli-grid{grid-template-columns:1fr}.ar .setup-scroll{padding:14px 16px}.ar .drawer-wide footer.setup-actions{padding:10px 16px}.ar .detail{grid-template-columns:90px minmax(0,1fr)}}
`;
