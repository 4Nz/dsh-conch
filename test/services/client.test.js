import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
test("客户端面板注入 RPC 和会话跳转，卸载回收注册", () => {
  let plugin;
  runInNewContext(
    readFileSync(new URL("../../lib/client.js", import.meta.url), "utf8"),
    {
      window: {
        __ModuleLoader__: {
          load(entry) {
            plugin = entry.factory(() => ({
              createElement: (type, props, ...children) => ({ type, props, children }),
              useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
              useEffect() {},
              useState: (initial) => [initial, () => {}],
            }));
          },
        },
      },
    },
  );
  const entries = [];
  let disposed = 0;
  const cleanups = [];
  plugin.apply({
    slots: {
      inject(_name, run) {
        const cleanup = run();
        if (_name !== "sidebar.panellist") cleanups.push(cleanup);
        return cleanup;
      },
      register(options, component) {
        entries.push({ options, component });
        return () => disposed++;
      },
    },
    connection: { rpc: { call() {} } },
    uiWorkspace: { openSession() {} },
  });
  const panel = entries.find((e) => e.options.name === "main");
  assert.ok(panel);
  assert.equal(typeof panel.options.inject().rpc.call, "function");
  assert.equal(typeof panel.options.inject().openSession, "function");
  const settings = entries.find(e => e.options.name === "settings.section");
  assert.equal(settings, undefined, "前端默认屏蔽 TeamRelay 设置页入口");
  const leading = entries.find(e => e.options.name === 'sidebar.session.row.leading');
  const hover = entries.find(e => e.options.name === 'sidebar.session.row.hover' && e.options.id === 'agent-relay.unread');
  const watcher = entries.find(e => e.options.name === 'shell.overlay' && e.options.id === 'agent-relay.unread');
  const notifyWatcher = entries.find(e => e.options.name === 'shell.overlay' && e.options.id === 'agent-relay.notify-watcher');
  const panelIcon = entries.find(e => e.options.name === 'sidebar.panellist');
  assert.ok(leading, '通过官方插槽提供会话未读标记');
  assert.ok(hover);
  assert.ok(watcher, '未读轮询不依赖侧栏展开或浏览器通知权限');
  assert.ok(notifyWatcher, '桌面通知轮询常驻 shell.overlay，不随侧栏图标 unpin 卸载');
  assert.equal(typeof notifyWatcher.options.inject().rpc.call, 'function');
  assert.equal(typeof notifyWatcher.options.inject().openSession, 'function');
  assert.ok(panelIcon);
  assert.equal(leading.options.inject().unread, watcher.options.inject().unread);
  const unread = { subscribe() {}, getSnapshot: () => new Map([['receiver', { sequence: 1 }]]) };
  assert.equal(leading.component({ sessionId: 'other', unread }), null);
  assert.equal(leading.component({ sessionId: 'receiver', unread }).props['aria-label'], '外部消息未读');
  assert.match(hover.component({ sessionId: 'receiver', unread }).children.join(''), /未读/);
  const dispatchRow = entries.find(e => e.options.name === "tool.call.toolview" && e.options.key === "relay_team_dispatch");
  const statusRow = entries.find(e => e.options.name === "tool.call.toolview" && e.options.key === "relay_team_status");
  assert.ok(dispatchRow && statusRow, "浏览器工具插槽应展示 TeamRelay 状态");
  const rowText = (entry, status) => entry.component({
    phase: "result", toolName: entry.options.key,
    block: { meta: { tasks: [{ target: "doubao", status }], self: false } },
  }).children.at(-1);
  assert.equal(rowText(dispatchRow, "running"), "已派发给豆包");
  assert.equal(rowText(statusRow, "succeeded"), "豆包已返回结果");
  assert.equal(rowText(statusRow, "unknown"), "豆包结果待确认");
  assert.equal(rowText(statusRow, "failed"), "豆包执行失败");
  const subPauseAction = entries.find(
    (e) =>
      e.options.name === "sidebar.workspaces.session.row.action" &&
      e.options.id === "agent-relay.subscription-pause-action",
  );
  const subPauseHover = entries.find(
    (e) =>
      e.options.name === "sidebar.session.row.hover" &&
      e.options.id === "agent-relay.subscription-pause",
  );
  const subOverlay = entries.find(
    (e) =>
      e.options.name === "shell.overlay" &&
      e.options.id === "agent-relay.subscription-overlay",
  );
  assert.ok(
    subPauseAction && subPauseHover && subOverlay,
    "通过官方插槽提供行内暂停按钮、悬停逐条暂停与聊天窗系统提示",
  );
  assert.equal(
    subPauseAction.options.inject().subscriptions,
    subOverlay.options.inject().subscriptions,
  );
  assert.equal(
    subPauseHover.options.inject().subscriptions,
    subOverlay.options.inject().subscriptions,
  );
  // 验证行内快捷暂停按钮（单条暂停指定 ID、多条暂停全部、无活跃订阅不渲染）。
  const pauseCalls = [];
  const makeSubs = (items) => ({
    subscribe() { return () => {}; },
    getSnapshot: () => ({
      bySession: new Map([["s1", items]]),
      activeSessionId: "s1",
      busySessions: new Set(),
      dismissedSignatures: new Map(),
      lastError: null,
    }),
    pauseSession(sessionId, ids) {
      pauseCalls.push({ sessionId, ids });
      return Promise.resolve({ ok: true });
    },
    resumeSubscription() { return Promise.resolve({ ok: true }); },
    dismissBanner() {},
    start() { return () => {}; },
  });
  const singleSub = [{ id: "sub-1", agent: "claude", external_session_id: "ext-1", external_session_title: "任务1", dsh_session_id: "s1", status: "active", topic: null, hard_expires_at: 999, updated_at: 1 }];
  const multiSubs = [...singleSub, { id: "sub-2", agent: "codex", external_session_id: "ext-2", external_session_title: "任务2", dsh_session_id: "s1", status: "active", topic: null, hard_expires_at: 999, updated_at: 2 }];
  assert.equal(subPauseAction.component({ sessionId: "none", subscriptions: makeSubs(singleSub) }), null);
  const singleActionBtn = subPauseAction.component({ sessionId: "s1", subscriptions: makeSubs(singleSub) });
  singleActionBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  const multiActionBtn = subPauseAction.component({ sessionId: "s1", subscriptions: makeSubs(multiSubs) });
  multiActionBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  assert.equal(pauseCalls.length, 2);
  assert.equal(pauseCalls[0].sessionId, "s1");
  assert.equal(Array.from(pauseCalls[0].ids).join(","), "sub-1");
  assert.equal(pauseCalls[1].sessionId, "s1");
  assert.equal(pauseCalls[1].ids, undefined);
  // 验证 HoverCard 暂停按钮使用深色卡片兼容配色，不使用失效的 --bg-surface。
  const hoverSingleBtn = subPauseHover.component({ sessionId: "s1", subscriptions: makeSubs(singleSub) });
  assert.match(String(hoverSingleBtn.props.style.color), /hovercard-label-primary/);
  assert.equal(String(hoverSingleBtn.props.style.background).includes("--bg-surface"), false);
  // 验证顶部悬浮提示条适配桌面端安全顶部偏移与 no-drag。
  const pausedOverlaySubs = makeSubs([{ ...singleSub[0], status: "paused" }]);
  const overlayEl = subOverlay.component({ subscriptions: pausedOverlaySubs });
  assert.equal(overlayEl.props.style.top, "var(--dsh-frame-overlay-top, 20px)");
  assert.equal(overlayEl.props.style.WebkitAppRegion, "no-drag");
  for (const cleanup of cleanups.reverse()) cleanup();
  assert.equal(disposed, 11);
});

test("新建订阅选择已有 Codex 会话，不展示专用会话创建和过时发送限制",async()=>{
 let plugin,cursor=0;const slots=[],effects=[];
 const react={
  createElement:(type,props,...children)=>({type,props:props??{},children:children.flat(Infinity).filter(x=>x!==null&&x!==false&&x!==undefined)}),
  useState(initial){const i=cursor++;if(!(i in slots))slots[i]=initial;return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
  useRef(initial){const i=cursor++;if(!(i in slots))slots[i]={current:initial};return slots[i];},
  useEffect(run,deps){const i=cursor++;if(!slots[i]||deps.some((d,j)=>d!==slots[i][j])){slots[i]=deps;effects.push(run);}},
 };
 runInNewContext(readFileSync(new URL('../../lib/client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load(entry){plugin=entry.factory(()=>react);}}}});
 let dshFailure=false;const subscriptions=[];
 const rpc={async call(_channel,method,args){
  if(method.endsWith('/agents'))return {ok:true,value:[{agent:'codex',capabilities:{snapshot:true,createSession:true}}]};
  if(method.endsWith('/list'))return {ok:true,value:{items:[],next_cursor:null}};
  if(method.endsWith('/sessions'))return {ok:true,value:args.agent==='codex'?[{id:'desktop-id',title:'已有桌面聊天',cwd:'C:/Project'}]:[]};
  if(method.endsWith('/dsh_sessions'))return dshFailure?{ok:false,error:{message:'接收会话暂不可用'}}:{ok:true,value:[]};
  if(method.endsWith('/current'))return{ok:true,value:{route:null,subscription:null}};
  if(method.endsWith('/subscribe')){subscriptions.push(args);return{ok:true,value:{schedule_ready:false,subscription:{planning_state:'pending'}}};}
  throw Error(method);
 }};
 const nodes=tree=>[tree,...tree.children.filter(x=>typeof x==='object').flatMap(nodes)];
 const render=()=>{cursor=0;return plugin.AgentRelayPanel({rpc,openSession(){}});};
 const flush=async()=>{for(const run of effects.splice(0))run();await new Promise(r=>setImmediate(r));};
 let tree=render();await flush();tree=render();
 nodes(tree).find(n=>n.type==='button'&&n.children.includes('新建订阅')).props.onClick();
 tree=render();await flush();tree=render();
 const label=nodes(tree).find(n=>n.type==='label'&&n.children.includes('Agent'));
 nodes(label).find(n=>n.type==='select').props.onChange({target:{value:'codex'}});
 tree=render();await flush();tree=render();
 assert.ok(nodes(tree).some(n=>n.type==='option'&&n.props.value==='desktop-id'));
 const fields=()=>nodes(tree).filter(n=>n.type==='input');
 assert.equal(fields().some(n=>n.props['aria-label']==='检查频率（分钟）'),false);
 assert.equal(fields().some(n=>n.props['aria-label']==='订阅超时（分钟）'),false);
 assert.equal(fields().find(n=>n.props['aria-label']==='连续失败阈值').props.value,'3');
 fields().find(n=>n.props['aria-label']==='关注主题（可选）').props.onChange({target:{value:'等待测试与审查完成，每5分钟汇报'}});
 tree=render();
 await nodes(tree).find(n=>n.type==='form').props.onSubmit({preventDefault(){}});
 assert.equal(subscriptions[0].topic,'等待测试与审查完成，每5分钟汇报');
 assert.equal('check_interval_seconds' in subscriptions[0],false);
 assert.equal('max_lifetime_seconds' in subscriptions[0],false);
 tree=render();nodes(tree).find(n=>n.type==='button'&&n.children.includes('新建订阅')).props.onClick();
 tree=render();await flush();tree=render();
 assert.equal(fields().find(n=>n.props['aria-label']==='关注主题（可选）').props.value,'');
 const text=nodes(tree).flatMap(n=>n.children.filter(x=>typeof x==='string')).join(' ');
 assert.equal(text.includes('新建 Codex 专用会话'),false);
 assert.equal(text.includes('仅支持向 Relay 创建'),false);
 dshFailure=true;
 nodes(tree).find(n=>n.type==='button'&&n.children.includes('刷新会话列表')).props.onClick();
 tree=render();await flush();tree=render();
 assert.ok(nodes(tree).some(n=>n.type==='option'&&n.props.value==='desktop-id'));
});

test('Codex 前置安装接入不再读取提示词，缺失 Skill 后可直接安装修复',async()=>{
 let plugin,cursor=0,healthy=false;const states=[],effects=[],calls=[];
 const react={createElement:(type,props,...children)=>({type,props:props??{},children:children.flat(Infinity).filter(x=>x!==null&&x!==false&&x!==undefined)}),
 useState(initial){const i=cursor++;if(!(i in states))states[i]=initial;return[states[i],v=>{states[i]=typeof v==='function'?v(states[i]):v;}];},
 useRef(initial){const i=cursor++;return states[i]??=( {current:initial} );},
 useEffect(run,deps){const i=cursor++;if(!states[i]||deps.some((d,j)=>d!==states[i][j])){states[i]=deps;effects.push(run);}}};
 runInNewContext(readFileSync(new URL('../../lib/client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load(e){plugin=e.factory(()=>react);}}}});
 const rpc={async call(_channel,method){calls.push(method);return{ok:true,value:method.endsWith('/list')?{items:[]}:method.endsWith('/agents')?[]:method.endsWith('/setup_check')?{overall:healthy?'ok':'needs_action',items:[{key:'skill',status:healthy?'ok':'missing',message:healthy?'已安装':'未安装'}]}:method.endsWith('/setup_install')?{overall:'changed',items:[{key:'skill',status:'ok',action:'installed',message:'已安装'}]}:{}};}};
 const nodes=tree=>[tree,...tree.children.filter(x=>typeof x==='object').flatMap(nodes)];
 const render=()=>{cursor=0;return plugin.AgentRelayPanel({rpc,openSession(){}});};
 const flush=async()=>{for(const run of effects.splice(0))run();await new Promise(r=>setImmediate(r));};
 let tree=render();await flush();tree=render();
 nodes(tree).find(n=>n.type==='button'&&n.children.includes('前置安装接入')).props.onClick();
 tree=render();await flush();tree=render();
 nodes(tree).find(n=>n.type==='button'&&n.props['data-dsh-part']==='setup-agent-tab'&&n.props['data-agent']==='codex').props.onClick();
 tree=render();await flush();tree=render();
 // 不再拉取安装提示词，也没有提示词文本框
 assert.equal(calls.some(x=>x.endsWith('/install_skill_preview')),false);
 assert.equal(nodes(tree).some(n=>n.type==='textarea'),false);
 // 两个 Agent 都有「安装 / 修复」按钮，点击后直接触发安装
 const installBtn=nodes(tree).find(n=>n.type==='button'&&n.children.includes('安装 / 修复'));
 assert.ok(installBtn);
 installBtn.props.onClick();
 await flush();tree=render();
 assert.equal(calls.some(x=>x.endsWith('/setup_install')),true);
 assert.equal(nodes(tree).some(n=>n.props.role==='alert'),false);
});

for (const changed of [false, true]) {
 test(`前置安装仍有未就绪项时不报告成功（部分修改：${changed}）`, async () => {
  const report = { overall: 'needs_action', items: [
   {key:'skill',status:'unavailable',action:'none',message:'插件缺少通知 Skill，请重新构建并重启'},
   ...(changed ? [{key:'notification',status:'ok',action:'installed',message:'凭证已生成'}] : []),
  ], next_steps: [] };
  const rpc={async call(_c,method){const endpoint=method.split('/').at(-1);return{ok:true,value:endpoint==='agents'?[]:endpoint==='list'?{items:[]}:report};}};
  const ui=clientHarness(rpc);let tree=ui.render();await ui.flush();tree=ui.render();
  ui.nodes(tree).find(n=>n.type==='button'&&n.children.includes('前置安装接入')).props.onClick();
  tree=ui.render();await ui.flush();tree=ui.render();
  await ui.nodes(tree).find(n=>n.type==='button'&&n.children.includes('安装 / 修复')).props.onClick();
  await ui.flush();
  tree=ui.render();
  const text=ui.nodes(tree).flatMap(n=>n.children.filter(c=>typeof c==='string')).join(' ');
  assert.equal(text.includes('所有项已就绪'),false);
  assert.equal(text.includes('安装完成'),false);
  assert.match(text,/仍有.*未就绪/);
 });
}

test('订阅列表：主动通知不显示立即检查与重新订阅，最近检查标注等待外部推送',async()=>{
 let plugin,cursor=0;const states=[],effects=[];
 const react={createElement:(type,props,...children)=>({type,props:props??{},children:children.flat(Infinity).filter(x=>x!==null&&x!==false&&x!==undefined)}),
 useState(initial){const i=cursor++;if(!(i in states))states[i]=initial;return[states[i],v=>{states[i]=typeof v==='function'?v(states[i]):v;}];},
 useRef(initial){const i=cursor++;return states[i]??=({current:initial});},
 useEffect(run,deps){const i=cursor++;if(!states[i]||deps.some((d,j)=>d!==states[i][j])){states[i]=deps;effects.push(run);}}};
 runInNewContext(readFileSync(new URL('../../lib/client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load(e){plugin=e.factory(()=>react);}}}});
 const now=Date.now();
 const base={agent:'claude',max_consecutive_failures:3,consecutive_failures:0,max_lifetime_seconds:3600,last_checked_at:null,last_check_status:null,schedule_task_id:null,notification:null,created_at:now-60_000,expires_at:now+3_600_000};
 const items=[
  {...base,id:'push-active',type:'push',external_session_id:'ext-1',external_session_title:'通知中的会话',status:'active',dsh_session_id:'dsh-1'},
  {...base,id:'push-ended',type:'push',external_session_id:'ext-2',external_session_title:'已结束的通知',status:'ended',end_reason:'delivered',dsh_session_id:null},
  {...base,id:'poll-active',type:'poll',external_session_id:'ext-3',external_session_title:'检查中的会话',status:'active',dsh_session_id:'dsh-3',schedule_task_id:'relay-poll-1',last_checked_at:now-30_000,last_check_status:'success'},
  {...base,id:'poll-ready-missing',type:'poll',external_session_id:'ext-5',external_session_title:'规划状态缺频率',status:'active',dsh_session_id:'dsh-5',planning_state:'ready',selected_interval_seconds:null},
  {...base,id:'poll-ended',type:'poll',external_session_id:'ext-4',external_session_title:'已结束的检查',status:'ended',end_reason:'completed',dsh_session_id:'dsh-4'},
 ];
 const rpc={async call(_channel,method){return{ok:true,value:method.endsWith('/agents')?[]:method.endsWith('/list')?{items,next_cursor:null}:{}};}};
 const nodes=tree=>[tree,...tree.children.filter(x=>typeof x==='object').flatMap(nodes)];
 const render=()=>{cursor=0;return plugin.AgentRelayPanel({rpc,openSession(){}});};
 const flush=async()=>{for(const run of effects.splice(0))run();await new Promise(r=>setImmediate(r));};
 let tree=render();await flush();tree=render();
 const headers=nodes(tree).filter(n=>n.type==='th').map(n=>n.children.filter(x=>typeof x==='string').join(''));
 assert.deepEqual(headers,['外部会话','Agent / 类型','订阅状态','频率','开始时间','有效期','最近检查','会话消息','操作']);
 const rows=nodes(tree).filter(n=>n.type==='tr');
 const rowOf=title=>rows.find(r=>nodes(r).some(n=>Array.isArray(n.children)&&n.children.includes(title)));
 const rowButtons=row=>nodes(row).filter(n=>n.type==='button').map(b=>b.children.filter(x=>typeof x==='string').join(''));
 const pushActive=rowButtons(rowOf('通知中的会话'));
 assert.ok(!pushActive.includes('立即检查'));
 assert.ok(nodes(rowOf('通知中的会话')).some(n=>Array.isArray(n.children)&&n.children.includes('等待外部推送')));
 assert.ok(nodes(rowOf('通知中的会话')).some(n=>Array.isArray(n.children)&&n.children.includes('不适用（主动通知）')));
 const pushEnded=rowButtons(rowOf('已结束的通知'));
 assert.ok(!pushEnded.includes('重新订阅'));
 assert.ok(pushEnded.includes('打开 DSH 接收会话')===false);
 assert.ok(!rowButtons(rowOf('检查中的会话')).includes('立即检查'));
 assert.ok(nodes(rowOf('检查中的会话')).some(n=>Array.isArray(n.children)&&n.children.includes('尚未选择频率')));
 const inconsistent=rowOf('规划状态缺频率');
 assert.ok(nodes(inconsistent).some(n=>Array.isArray(n.children)&&n.children.includes('待 DSH 规划')));
 assert.ok(!nodes(inconsistent).some(n=>Array.isArray(n.children)&&n.children.includes('频率已规划')));
 assert.ok(rowButtons(rowOf('已结束的检查')).includes('重新订阅'));
});

test('前置安装按服务端登记渲染新 Skill，待接入禁选，切换 Agent 清空选择', async () => {
 const calls = [];
 const rpc = { async call(_c, method, args) {
  const endpoint = method.split('/').at(-1); calls.push({ endpoint, args });
  return { ok: true, value: endpoint === 'list' ? { items: [] } : endpoint === 'agents' ? [] : { overall: 'ok', items: [], next_steps: [], optional_skills: [{name:'new-agent-notify',label:'新 Agent',available:true},{name:'pending-agent-notify',label:'待适配 Agent',available:false,reason:'待接入'}] } };
 } };
 const ui = clientHarness(rpc); let tree = ui.render(); await ui.flush(); tree = ui.render();
 ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('前置安装接入')).props.onClick();
 tree = ui.render(); await ui.flush(); tree = ui.render();
 const boxes = () => ui.nodes(tree).filter(n => n.type === 'input' && n.props.type === 'checkbox');
 assert.equal(boxes().length, 2); assert.ok(boxes().every(n => n.props.checked === false));
 assert.equal(boxes()[1].props.disabled, true);
 assert.ok(ui.nodes(tree).some(n => n.children?.includes('待适配 Agent（待接入）')));
 boxes()[0].props.onChange({ target: { checked: true } });
 tree = ui.render(); await ui.flush(); tree = ui.render();
 ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('重新检查并修复')).props.onClick();
 await ui.flush(); tree = ui.render();
 assert.equal(calls.find(c => c.endpoint === 'setup_install').args.optional_skills.join(','), 'new-agent-notify');
 ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'setup-agent-tab' && n.props['data-agent'] === 'codex').props.onClick();
 tree = ui.render(); await ui.flush(); tree = ui.render();
 assert.ok(boxes().every(n => n.props.checked === false));
 assert.equal(calls.filter(c => c.endpoint === 'setup_check').at(-1).args.agent, 'codex');
 assert.equal(calls.filter(c => c.endpoint === 'setup_check').at(-1).args.optional_skills.length, 0);
});

function clientHarness(rpc, extra = {}) {
 let plugin, cursor = 0; const states = [], effects = [], timers = [], opened = [];
 const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== null && x !== false && x !== undefined) }),
  useState(initial) { const i = cursor++; if (!(i in states)) states[i] = initial; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; },
  useRef(initial) { const i = cursor++; return states[i] ??= { current: initial }; },
  useEffect(run, deps) { const i = cursor++; if (!states[i] || deps.some((d, j) => d !== states[i][j])) { states[i] = deps; effects.push(run); } },
 };
 runInNewContext(readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(e) { plugin = e.factory(() => react); } } },
  setInterval(run) { timers.push(run); return timers.length; }, clearInterval() {}, ...extra,
 });
 const nodes = tree => [tree, ...tree.children.filter(x => typeof x === 'object').flatMap(nodes)];
 const render = () => { cursor = 0; return plugin.AgentRelayPanel({ rpc, openSession(id) { opened.push(id); } }); };
 const flush = async () => { for (const run of effects.splice(0)) run(); await new Promise(r => setImmediate(r)); };
 return { nodes, render, flush, timers, opened, mountIcon(iconProps = {}) {
  let icon;
  let notifyWatcher;
  plugin.apply({
   slots: {
    inject(_n, run) { return run(); },
    register(options, component) {
     if (options.name === 'sidebar.panellist') icon = component;
     if (options.name === 'shell.overlay' && options.id === 'agent-relay.notify-watcher') notifyWatcher = component;
     return () => {};
    },
   },
   connection: { rpc },
   uiWorkspace: { openSession(id) { opened.push(id); } },
  });
  cursor = 0;
  notifyWatcher({ rpc, openSession: id => opened.push(id) });
  return icon({ rpc, ...iconProps });
 }, mountNotifyOnly() {
  let notifyWatcher;
  plugin.apply({
   slots: {
    inject(_n, run) { return run(); },
    register(options, component) {
     if (options.name === 'shell.overlay' && options.id === 'agent-relay.notify-watcher') notifyWatcher = component;
     return () => {};
    },
   },
   connection: { rpc },
   uiWorkspace: { openSession(id) { opened.push(id); } },
  });
  cursor = 0;
  notifyWatcher({ rpc, openSession: id => opened.push(id) });
 } };
}

const bridgeSub = (extra = {}) => ({ id: 'old', agent: 'claude', type: 'poll', external_session_id: 'ext', external_session_title: '原关注会话', status: 'active', topic: '等待审查完成', muted: 0, dsh_session_id: 'original-dsh', planning_state: 'pending', selected_interval_seconds: null, pending_events: 2, decision_batch: { id: 'batch', state: 'unknown_attention' }, max_consecutive_failures: 3, consecutive_failures: 0, created_at: Date.now(), expires_at: Date.now()+86400000, ...extra });

test('主题冲突通过精确current询问，继续保留原主题并恢复，停止重新来才创建', async () => {
 const calls = []; let current = bridgeSub({ status: 'paused', muted: 1 });
 const rpc = { async call(_channel, method, args) {
  const endpoint = method.split('/').at(-1); calls.push({ endpoint, args });
  const values = { agents: [], list: { items: [], next_cursor: null }, sessions: [{ id:'ext', title:'原关注会话' }], dsh_sessions: [], dsh_session_status: {id:'original-dsh',status:'available'}, current: { route:{ dsh_session_id:'original-dsh' }, subscription: current }, resume:{}, stop:{}, subscribe:{ subscription:bridgeSub(), schedule_ready:false } };
  if (endpoint === 'stop') current = null;
  return { ok:true, value:values[endpoint] };
 } };
 const ui = clientHarness(rpc); const { nodes } = ui;
 let tree = ui.render(); await ui.flush(); tree = ui.render();
 async function createConflict() {
  nodes(tree).find(n=>n.type==='button'&&n.children.includes('新建订阅')).props.onClick(); tree=ui.render(); await ui.flush(); tree=ui.render();
  const external=nodes(tree).find(n=>n.type==='label'&&n.children.includes('外部会话')); nodes(external).find(n=>n.type==='select').props.onChange({target:{value:'ext'}});
  nodes(tree).find(n=>n.props['aria-label']==='关注主题（可选）').props.onChange({target:{value:'等待发布'}});
  tree=ui.render(); await nodes(tree).find(n=>n.type==='form').props.onSubmit({preventDefault(){}}); tree=ui.render();
 }
 await createConflict();
 assert.equal(calls.some(c=>c.endpoint==='subscribe'),false);
 assert.equal(calls.filter(c=>c.endpoint==='current').at(-1).args.external_session_id,'ext');
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('继续原关注')).props.onClick(); await ui.flush(); tree=ui.render();
 assert.equal(calls.some(c=>c.endpoint==='resume'&&c.args.subscription_id==='old'),true);
 assert.equal(calls.some(c=>c.endpoint==='stop'),false); assert.deepEqual(ui.opened,['original-dsh']);
 await createConflict();
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('停止重新来')).props.onClick(); await ui.flush(); tree=ui.render();
 const mutation=calls.filter(c=>['stop','subscribe'].includes(c.endpoint));
 assert.deepEqual(mutation.map(c=>c.endpoint),['stop','subscribe']); assert.equal(mutation[1].args.topic,'等待发布');
 assert.equal('dsh_session_id' in mutation[1].args,false);
});

test('详情真实显示规划与批次状态，事件续页保留旧页，原批次只读恢复', async () => {
 const calls=[]; const sub=bridgeSub(); let missingBatch=false;
 const rpc={async call(_channel,method,args){const endpoint=method.split('/').at(-1);calls.push({endpoint,args});
  return{ok:true,value:endpoint==='agents'?[]:endpoint==='list'?{items:[sub]}:endpoint==='events'?args.after_sequence===0?{items:[{seq:1,id:'e1',kind:'push',body:'第一条进展',batch_id:'b1',decision_version:1,delivery_state:'muted',created_at:Date.now()}],next_sequence:1}:{items:[{seq:2,id:'e2',kind:'history',body:'第二条进展',batch_id:'b2',decision_version:2,delivery_state:'needs_attention',created_at:Date.now()}],next_sequence:null}:endpoint==='batch'?missingBatch?{status:'not_found'}:{status:'unknown_attention',batch_id:'b1',decision_version:1,events:[{id:'e1',body:'原事实'}]}:{}};
 }};
 const ui=clientHarness(rpc);const{nodes}=ui;let tree=ui.render();await ui.flush();tree=ui.render();
 const text=()=>nodes(tree).flatMap(n=>n.children.filter(c=>typeof c==='string')).join(' ');
 assert.ok(text().includes('关注中'));assert.ok(text().includes('待 DSH 规划'));assert.ok(text().includes('尚未选择频率'));assert.ok(text().includes('投递未知，待人工核对'));
 nodes(tree).find(n=>n.type==='button'&&n.children.includes('原关注会话')).props.onClick();tree=ui.render();await ui.flush();tree=ui.render();
 assert.ok(text().includes('第一条进展'));assert.ok(text().includes('已暂停接收 Agent 消息'));
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('更多事件')).props.onClick();await ui.flush();tree=ui.render();
 assert.ok(text().includes('第一条进展'));assert.ok(text().includes('第二条进展'));assert.ok(text().includes('待人工处理'));
 assert.equal(calls.filter(c=>c.endpoint==='events').at(-1).args.after_sequence,1);
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('读取原批次')).props.onClick();await ui.flush();tree=ui.render();
 assert.ok(text().includes('原事实'));assert.equal(calls.some(c=>c.endpoint==='decide'),false);
 missingBatch=true;await nodes(tree).find(n=>n.type==='button'&&n.children.includes('读取原批次')).props.onClick();await ui.flush();tree=ui.render();
 assert.ok(text().includes('记录不存在'));
});

test('重新关注不带旧时间或强制接收会话，编辑仅改失败阈值，屏蔽独立调用', async () => {
 const calls=[];let sub=bridgeSub({status:'ended'});
 const rpc={async call(_channel,method,args){const endpoint=method.split('/').at(-1);calls.push({endpoint,args});return{ok:true,value:endpoint==='agents'?[]:endpoint==='list'?{items:[sub]}:endpoint==='current'?{route:{dsh_session_id:'original-dsh'},subscription:null}:endpoint==='subscribe'?{subscription:sub,schedule_ready:false}:endpoint==='events'?{items:[],next_sequence:null}:{}};}};
 const ui=clientHarness(rpc);const{nodes}=ui;let tree=ui.render();await ui.flush();tree=ui.render();
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('重新订阅')).props.onClick();await ui.flush();tree=ui.render();
 const renew=calls.find(c=>c.endpoint==='subscribe').args;
 assert.equal(renew.topic,'等待审查完成');assert.equal('dsh_session_id' in renew,false);assert.equal('max_lifetime_seconds' in renew,false);assert.equal('check_interval_seconds' in renew,false);
 nodes(tree).find(n=>n.type==='button'&&n.children.includes('原关注会话')).props.onClick();tree=ui.render();await ui.flush();tree=ui.render();
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('暂停接收 Agent 消息')).props.onClick();await ui.flush();tree=ui.render();
 assert.equal(calls.find(c=>c.endpoint==='mute').args.muted,true);assert.equal(calls.some(c=>c.endpoint==='stop'),false);
 sub={...sub,status:'active'};nodes(tree).find(n=>n.type==='button'&&n.children.includes('刷新')).props.onClick();await ui.flush();tree=ui.render();
 nodes(tree).find(n=>n.type==='button'&&n.children.includes('原关注会话')).props.onClick();tree=ui.render();await ui.flush();tree=ui.render();
 nodes(tree).find(n=>n.type==='button'&&n.children.includes('修改配置')).props.onClick();tree=ui.render();
 assert.equal(nodes(tree).some(n=>n.type==='input'&&n.props['aria-label']?.includes('分钟')),false);
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('保存')).props.onClick();await ui.flush();
 assert.deepEqual(Object.keys(calls.find(c=>c.endpoint==='update').args).sort(),['max_consecutive_failures','subscription_id']);
});

test('通知分页使用时间加ID游标，同毫秒50条续页不漏报并持久保存', async () => {
 const calls=[],notifications=[];const storage=new Map([['dsh-agent-relay:notify:lastSeen','100']]);
 class Notify { static permission='granted'; constructor(title,options){notifications.push({title,...options});} }
 const first=Array.from({length:50},(_,i)=>({id:`n${i}`,created_at:101,cursor:{created_at:101,id:`n${i}`},result:'progress',delivery_status:'delivered',summary:`进展${i}`}));
 const rpc={async call(_c,_method,args){calls.push(args);return{ok:true,value:calls.length===1?first:calls.length===2?[{id:'z',created_at:101,cursor:{created_at:101,id:'z'},result:'progress',delivery_status:'unknown_attention',summary:'最后进展'}]:[]};}};
 const ui=clientHarness(rpc,{Notification:Notify,localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)}});
 ui.mountNotifyOnly();await ui.flush();
 assert.equal(notifications.length,51);assert.equal(calls[1].after,101);assert.equal(calls[1].after_id,'n49');
 assert.deepEqual(JSON.parse(storage.get('dsh-agent-relay:notify:lastSeen')),{created_at:101,id:'z'});
 await ui.timers[0]();assert.equal(calls[2].after_id,'z');assert.ok(notifications.at(-1).body.includes('待人工核对'));
});

test('AgentRelayIcon 适配宿主传入的侧栏尺寸且不重复挂载通知轮询', async () => {
 const methods = [];
 const rpc = { async call(_c, method) { methods.push(method); return { ok: true, value: {} }; } };
 const ui = clientHarness(rpc, {
  Notification: class { static permission = 'granted'; },
  localStorage: { getItem: () => '1', setItem() {} },
 });
 let iconComponent;
 let plugin;
 runInNewContext(readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(e) { plugin = e.factory(() => ({
   createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }),
   useState: (initial) => [initial, () => {}],
   useEffect: (run) => run(),
  })); } } },
  setInterval: () => 1,
  clearInterval() {},
 });
 plugin.apply({
  slots: {
   inject(_n, run) { return run(); },
   register(options, component) {
    if (options.name === 'sidebar.panellist') iconComponent = component;
    return () => {};
   },
  },
  connection: { rpc },
  uiWorkspace: { openSession() {} },
 });
 const expanded = iconComponent({ rpc, size: 16, active: false });
 assert.equal(expanded.props.style.width, '16px');
 assert.equal(expanded.props.style.height, '16px');
 assert.equal(expanded.children.at(-1).props.width, '16');
 const collapsed = iconComponent({ rpc, size: 18, active: true });
 assert.equal(collapsed.props.style.width, '18px');
 assert.equal(collapsed.children.at(-1).props.height, '18');
 const fallback = iconComponent({ rpc });
 assert.equal(fallback.props.style.width, '20px');
 await ui.flush();
 assert.equal(methods.some(m => m.endsWith('/notify_poll')), false, '侧栏图标不再持有桌面通知轮询');
});

test('同主题新建返回暂停关注时如实提示，明确继续才恢复原关注', async () => {
 const calls=[];const sub=bridgeSub({status:'paused',planning_state:'ready',selected_interval_seconds:300});
 const rpc={async call(_channel,method,args){const endpoint=method.split('/').at(-1);calls.push({endpoint,args});return{ok:true,value:endpoint==='agents'?[]:endpoint==='list'?{items:[]}:endpoint==='sessions'?[{id:'ext',title:'原关注会话'}]:endpoint==='dsh_sessions'?[]:endpoint==='dsh_session_status'?{id:'original-dsh',status:'available'}:endpoint==='current'?{route:{dsh_session_id:'original-dsh'},subscription:sub}:endpoint==='subscribe'?{subscription:sub,schedule_ready:false}:{}};}};
 const ui=clientHarness(rpc);const{nodes}=ui;let tree=ui.render();await ui.flush();tree=ui.render();
 nodes(tree).find(n=>n.type==='button'&&n.children.includes('新建订阅')).props.onClick();tree=ui.render();await ui.flush();tree=ui.render();
 nodes(nodes(tree).find(n=>n.type==='label'&&n.children.includes('外部会话'))).find(n=>n.type==='select').props.onChange({target:{value:'ext'}});
 nodes(tree).find(n=>n.props['aria-label']==='关注主题（可选）').props.onChange({target:{value:sub.topic}});
 tree=ui.render();await nodes(tree).find(n=>n.type==='form').props.onSubmit({preventDefault(){}});tree=ui.render();
 const text=()=>nodes(tree).flatMap(n=>n.children.filter(c=>typeof c==='string')).join(' ');
 assert.ok(text().includes('原关注仍已暂停'));
 assert.equal(text().includes('等待 DSH 判断或宿主提醒对账'),false);
 assert.equal(calls.filter(c=>c.endpoint==='subscribe').length,1);
 assert.equal(calls.some(c=>c.endpoint==='resume'),false);
 assert.equal(calls.some(c=>c.endpoint==='stop'),false);
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('继续关注')).props.onClick();await ui.flush();tree=ui.render();
 assert.equal(calls.filter(c=>c.endpoint==='resume').length,1);
 assert.equal(calls.find(c=>c.endpoint==='resume').args.subscription_id,'old');
 assert.ok(text().includes('已继续原关注'));assert.deepEqual(ui.opened,['original-dsh']);
});

test('任务跟踪页面暂不展示会话路由管理',async()=>{
 const route={id:'route-only',kind:'route',agent:'claude',external_session_id:'push-external',dsh_session_id:'push-dsh',subscription:null,pending_events:1};
 const rpc={async call(_c,method){const endpoint=method.split('/').at(-1);return{ok:true,value:endpoint==='routes'?{items:[route],next_cursor:null}:endpoint==='list'?{items:[]}:endpoint==='agents'?[]:{}};}};
 const ui=clientHarness(rpc),{nodes}=ui;let tree=ui.render();await ui.flush();tree=ui.render();
 assert.equal(nodes(tree).some(n=>n.type==='h2'&&n.children.includes('会话路由')),false);
 assert.equal(nodes(tree).some(n=>n.props?.['aria-label']==='会话路由管理'),false);
});

test('真实push不展示路由管理，浏览器通知仍按原路由打开DSH',async t=>{
 const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {openRelayStore}=await import('../../lib/storage/index.js'),{createBridgeService}=await import('../../lib/services/bridge.js'),{createRelayService}=await import('../../lib/services/relay.js'),{registerRelayApi}=await import('../../lib/api.js');
 const dir=mkdtempSync(join(tmpdir(),'route-ui-')),store=openRelayStore({dataDir:dir});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const adapters={get:()=>({capabilities:()=>({snapshot:true}),snapshot:async()=>({closed:false,cursor:null,title:null,cwd:null})}),list:()=>[]};
 const bridge=createBridgeService({store,adapters,scheduler:{create:async()=>"task",delete:async()=>true,catalog:async()=>[]},transport:{idle:async()=>true,deliver:async()=>({status:'delivered'}),confirm:async()=>"delivered"},createSession:async()=>"original-push-dsh",now:()=>1000});
 await bridge.push({agent:'claude',external_session_id:'pure-external',request_id:'browser-notice',summary:'实时进展',result:'completed'});
 const relay=createRelayService({store,bridge,adapters,subscriptions:{},checks:{},notifications:{drain:async()=>{}},skillInstall:{},listDshSessions:async()=>[]});
 const registered=[];registerRelayApi({fetch:{register(route){registered.push(route);return()=>{};}}},relay);
 const rpc={async call(_channel,method,args){const route=registered.find(r=>r.path===`/api/${method}`);assert.ok(route);const res=await route.fetch(new Request(`http://localhost/api/${method}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'ui',method,payload:args??{}})}));return(await res.json()).result;}};
 const ui=clientHarness(rpc);let tree=ui.render();await ui.flush();tree=ui.render();assert.equal(ui.nodes(tree).some(n=>n.type==='h2'&&n.children.includes('会话路由')),false);
 assert.equal(store.subscriptions.list().items.length,0);
 const notices=[];class Notify{static permission='granted';constructor(title,options){this.title=title;this.options=options;notices.push(this);}}
 const storage=new Map([['dsh-agent-relay:notify:lastSeen','1']]);const icon=clientHarness(rpc,{Notification:Notify,localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}});icon.mountIcon();await icon.flush();assert.equal(notices.length,1);assert.equal(typeof notices[0].onclick,'function');notices[0].onclick();assert.deepEqual(icon.opened,['original-push-dsh']);
});

test('打开接收会话先核对状态，历史订阅保留原目标，异常时留在列表', async () => {
 const sub = bridgeSub({status:'ended', dsh_session_id:'historical-dsh'});
 let status = 'archived', failure = false;
 const calls = [];
 const rpc = {async call(_channel, method, args) {
  const endpoint = method.split('/').at(-1); calls.push({endpoint,args});
  if (endpoint === 'dsh_session_status') return failure ? {ok:false,error:{message:'宿主查询失败'}} : {ok:true,value:{id:args.dsh_session_id,status}};
  return {ok:true,value:endpoint==='agents'?[]:endpoint==='list'?{items:[sub]}:endpoint==='routes'?{items:[]}:{}};
 }};
 const ui = clientHarness(rpc);
 ui.render(); await ui.flush();
 const click = async () => {
  const button = ui.nodes(ui.render()).find(n=>n.type==='button'&&n.children.includes('打开 DSH 接收会话'));
  assert.ok(button, '按钮应明确指向 DSH 接收会话');
  await button.props.onClick(); await ui.flush();
 };
 const text = () => ui.nodes(ui.render()).flatMap(n=>n.children.filter(c=>typeof c==='string')).join(' ');
 await click(); assert.deepEqual(ui.opened,[]); assert.match(text(),/已归档.*恢复/);
 status = 'missing'; await click(); assert.deepEqual(ui.opened,[]); assert.match(text(),/不存在/);
 status = 'available'; failure = true; await click(); assert.deepEqual(ui.opened,[]); assert.match(text(),/宿主查询失败/);
 failure = false; await click(); assert.deepEqual(ui.opened,['historical-dsh']);
 assert.ok(calls.filter(c=>c.endpoint==='dsh_session_status').every(c=>c.args.dsh_session_id==='historical-dsh'));
 assert.ok(!calls.some(c=>['current','subscribe','create_session'].includes(c.endpoint)));
});

test('后台沙箱默认不勾选，仅安装提交勾选值和自检版本', async () => {
  const installs = [];
  const rpc = { async call(_channel, method, args) {
    const endpoint = method.split('/').at(-1);
    if (endpoint === 'setup_install') installs.push(args);
    const report = { overall: 'ok', items: [], agy_sandbox: { status: 'missing', revision: 'latest' } };
    return { ok: true, value: endpoint === 'list' ? { items: [] } : endpoint === 'agents' ? [] : report };
  } };
  const ui = clientHarness(rpc);
  let tree = ui.render();
  const button = label => ui.nodes(tree).find(n => n.type === 'button' && n.children.includes(label));
  const sandbox = () => ui.nodes(tree).find(n => n.type === 'input' && n.props.type === 'checkbox');
  button('前置安装接入').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'setup-agent-tab' && n.props['data-agent'] === 'agy').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.equal(sandbox().props.checked, false);
  button('重新检查并修复').props.onClick();
  await ui.flush(); tree = ui.render();
  assert.equal(installs[0].enable_agy_sandbox, undefined);
  sandbox().props.onChange({ target: { checked: true } });
  tree = ui.render();
  button('重新检查并修复').props.onClick();
  await ui.flush();
  assert.equal(installs[1].agent, 'agy');
  assert.equal(installs[1].enable_agy_sandbox, true);
  assert.equal(installs[1].agy_sandbox_revision, 'latest');
});

test('前置安装抽屉：Antigravity 直接展示 Automations 开启提示与示意图，Codex 展示 CLI 默认安装与 PowerShell 提示', async () => {
  let mode = 'agy_offline';
  const rpc = {
    async call(_channel, method, args) {
      const endpoint = method.split('/').at(-1);
      if (endpoint === 'list') return { ok: true, value: { items: [] } };
      if (endpoint === 'agents') return { ok: true, value: [] };
      if (endpoint === 'setup_check') {
        if (args.agent === 'agy') {
          return {
            ok: true,
            value: {
              overall: 'ok',
              items: [],
              sessions: { online: mode === 'agy_online' ? 1 : 0, need_restart: [] },
              next_steps: [],
            },
          };
        }
        if (args.agent === 'codex') {
          return {
            ok: true,
            value: mode === 'codex_missing'
              ? { overall: 'needs_action', items: [{ key: 'codex', status: 'missing', message: '未检测到可用的 codex 命令' }], next_steps: [] }
              : { overall: 'needs_action', items: [{ key: 'codex', status: 'ok', message: 'Codex 0.174.0' }, { key: 'codex_ps_shim', status: 'outdated', message: 'PowerShell 拦截了 codex.ps1' }], next_steps: [] },
          };
        }
      }
      return { ok: true, value: { overall: 'ok', items: [], next_steps: [] } };
    },
  };
  const ui = clientHarness(rpc);
  let tree = ui.render();
  await ui.flush();
  tree = ui.render();
  ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('前置安装接入')).props.onClick();
  tree = ui.render();
  await ui.flush();
  tree = ui.render();

  const selectTab = (id) => ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'setup-agent-tab' && n.props['data-agent'] === id);

  // 切换到 Antigravity，直接可见 Automations 提示卡片与内联 PNG 示意图
  selectTab('agy').props.onClick();
  tree = ui.render();
  await ui.flush();
  tree = ui.render();
  const agyGuide = ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'agy-automations-guide');
  assert.ok(agyGuide, '应展示 Antigravity Automations 提示');
  const agyText = ui.nodes(agyGuide).flatMap(n => n.children.filter(c => typeof c === 'string')).join(' ');
  assert.match(agyText, /Automations.*DSH Agent Relay Bridge/);
  const img = ui.nodes(agyGuide).find(n => n.type === 'img');
  assert.ok(img && typeof img.props.src === 'string' && img.props.src.startsWith('data:image/png;base64,'), '应附带内联 PNG 示意图');

  // 切换到 Codex（CLI 缺失）：展示默认安装 CLI 提示，且主按钮可用
  mode = 'codex_missing';
  selectTab('codex').props.onClick();
  tree = ui.render();
  await ui.flush();
  tree = ui.render();
  const codexGuide = ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'codex-cli-guide');
  assert.ok(codexGuide, 'Codex CLI 缺失时应展示默认安装提示');
  const installBtn = ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('安装 / 修复'));
  assert.ok(installBtn && !installBtn.props.disabled, 'Codex CLI 缺失且可自动安装时「安装 / 修复」按钮应可点击');

  // 切换到 Windows PowerShell 拦截态：展示 codex.ps1 拦截提示
  mode = 'codex_ps_shim';
  ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('检查安装状态')).props.onClick();
  await ui.flush();
  tree = ui.render();
  const psGuide = ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'codex-ps-shim-guide');
  assert.ok(psGuide, 'Windows PowerShell 拦截 codex.ps1 时应展示修复提示');
});

test('前置安装抽屉：按本机实测自动默认勾选接力 Skill，豆包独立接入且零跨 Agent 串台', async () => {
  const calls = [];
  let doubaoState = 'signed_out';
  let claudeHasDoubao = false;
  const catalog = [
    { name: 'claude-notify', label: '向 Claude 会话发送消息', target_agent: 'claude', available: true, reason: null },
    { name: 'codex-notify', label: '向 Codex 会话发送消息', target_agent: 'codex', available: true, reason: null },
    { name: 'agy-notify', label: '向 Antigravity 会话发送消息', target_agent: 'agy', available: true, reason: null },
    { name: 'hermes-notify', label: '向 Hermes 接力', target_agent: 'hermes', available: true, reason: null },
    { name: 'doubao-notify', label: '向豆包会话发送消息', target_agent: 'doubao', available: true, reason: null },
  ];
  const makeOverview = () => ({
    plugin_version: '0.4.0',
    previous_version: null,
    upgraded: false,
    dismissed: false,
    first_time: false,
    auto_synced_count: 0,
    needs_attention: false,
    show_banner: false,
    checked_at: Date.now(),
    agents: [
      { agent: 'claude', configured: true, detected: true, overall: 'ok', version: '2.1.0', installed_optional_skills: claudeHasDoubao ? ['doubao-notify'] : [], outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
      { agent: 'codex', configured: true, detected: true, overall: 'ok', version: '0.114.0', installed_optional_skills: [], outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
      { agent: 'agy', configured: false, detected: true, overall: 'needs_action', version: '1.12.0', installed_optional_skills: [], outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
      { agent: 'hermes', configured: false, detected: false, overall: 'unavailable', version: null, installed_optional_skills: [], outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
    ],
    doubao: {
      configured: doubaoState === 'connected',
      auth: { state: doubaoState, message: doubaoState === 'connected' ? '豆包连接正常' : '尚未登录豆包' },
      installed_on: claudeHasDoubao ? ['claude'] : [],
    },
    detected_agents: {
      claude: { installed: true, reason: 'Claude 2.1.0' },
      codex: { installed: true, reason: 'Codex 0.114.0' },
      agy: { installed: true, reason: 'Antigravity 1.12.0' },
      hermes: { installed: false, reason: '未检测到 Hermes' },
      doubao: { installed: doubaoState === 'connected', reason: doubaoState === 'connected' ? '豆包已连接' : '豆包尚未登录' },
    },
  });
  const rpc = {
    async call(_channel, method, args) {
      const endpoint = method.split('/').at(-1);
      calls.push({ endpoint, args });
      if (endpoint === 'list') return { ok: true, value: { items: [] } };
      if (endpoint === 'agents') return { ok: true, value: [] };
      if (endpoint === 'setup_overview') return { ok: true, value: makeOverview() };
      if (endpoint === 'team_doubao') {
        if (args?.action === 'login') doubaoState = 'connected';
        return { ok: true, value: { state: doubaoState, message: doubaoState === 'connected' ? '豆包连接正常' : '尚未登录豆包' } };
      }
      if (endpoint === 'setup_install') {
        if (args.agent === 'claude' && args.optional_skills?.includes('doubao-notify')) claudeHasDoubao = true;
        return { ok: true, value: { agent: args.agent, overall: 'changed', version: '2.1.0', items: [{ key: 'doubao-notify', status: 'ok', action: 'installed', message: '已安装' }], optional_skills: catalog, installed_optional_skills: args.optional_skills ?? [], next_steps: [] } };
      }
      if (endpoint === 'setup_check') {
        return {
          ok: true,
          value: {
            agent: args.agent,
            overall: 'ok',
            version: '2.1.0',
            items: [],
            agy_sandbox: { key: 'agy_sandbox', status: 'missing', path: '/tmp/agy', message: '未开启' },
            doubao_auth: args.optional_skills?.includes('doubao-notify')
              ? { state: doubaoState, message: '尚未登录豆包' }
              : undefined,
            optional_skills: catalog,
            installed_optional_skills:
              args.agent === 'agy'
                ? ['agy-notify', 'doubao-notify']
                : claudeHasDoubao && args.agent === 'claude'
                  ? ['doubao-notify']
                  : [],
            next_steps: [],
          },
        };
      }
      return { ok: true, value: {} };
    },
  };
  const ui = clientHarness(rpc);
  let tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('前置安装接入')).props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();

  // 左侧导航应包含 6 个独立 Agent（含 Grok 与豆包）
  const navAgents = ui.nodes(tree)
    .filter(n => n.props?.['data-dsh-part'] === 'setup-agent-tab')
    .map(n => n.props['data-agent']);
  assert.deepEqual(navAgents, ['claude', 'codex', 'agy', 'hermes', 'grok', 'doubao']);

  // Claude 页应按本机实测默认勾选 claude-notify（支持跨本 Agent 会话）、codex-notify 和 agy-notify，不勾 hermes-notify（未检测到）与 doubao-notify（未登录）
  const checkedSkillNames = () => ui.nodes(tree)
    .filter(n => n.props?.className?.includes('setup-skill-card') && n.props.className.includes('checked'))
    .map(card => ui.nodes(card).find(n => n.props?.className === 'setup-skill-name')?.children.join(''));
  assert.deepEqual(checkedSkillNames(), ['claude-notify', 'codex-notify', 'agy-notify']);

  // Claude 页绝不串台渲染 agy 沙箱或整块豆包登录面板
  assert.equal(ui.nodes(tree).some(n => n.props?.['data-dsh-part'] === 'doubao-auth-guide'), false);
  const allTextClaude = ui.nodes(tree).flatMap(n => n.children.filter(c => typeof c === 'string')).join(' ');
  assert.equal(allTextClaude.includes('允许 agy CLI 在沙箱内自动执行终端命令'), false);

  // 手动勾选 doubao-notify（此时豆包未登录）：卡片出现「豆包未登录 · 去登录 ↗」跳转按钮，点击直达豆包独立页签
  const doubaoCard = ui.nodes(tree).find(n =>
    n.props?.className?.includes('setup-skill-card') &&
    ui.nodes(n).some(x => x.children?.includes('doubao-notify')),
  );
  ui.nodes(doubaoCard).find(n => n.type === 'input').props.onChange({ target: { checked: true } });
  tree = ui.render(); await ui.flush(); tree = ui.render();
  const jumpBtn = ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('豆包未登录 · 去登录 ↗'));
  assert.ok(jumpBtn, '未登录豆包时勾选 doubao-notify 应出现直达豆包页的跳转按钮');
  jumpBtn.props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();

  // 已切到独立「豆包」页签：展示豆包登录面板与 4 个本地 Agent 分发矩阵，不调用 setup_check("doubao")
  assert.equal(calls.some(c => c.endpoint === 'setup_check' && c.args?.agent === 'doubao'), false);
  assert.ok(ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'doubao-auth-guide'));
  const dist = ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'doubao-distribution');
  assert.ok(dist, '豆包独立页应展示 doubao-notify 分发状态矩阵');

  // 在豆包页点「一键补装」给 Claude 安装 doubao-notify，且常规态不重复渲染「登录豆包」按钮
  const loginBtns = ui.nodes(tree).filter(n => n.type === 'button' && n.children.includes('登录豆包'));
  assert.equal(loginBtns.length, 1, '豆包页常规态只应在底部操作栏渲染一个「登录豆包」按钮');
  const claudeDistRow = ui.nodes(dist).find(n => n.props?.className === 'setup-dist-row' && ui.nodes(n).some(x => x.children?.includes('Claude Code')));
  ui.nodes(claudeDistRow).find(n => n.type === 'button' && n.children.includes('一键补装')).props.onClick();
  await ui.flush(); tree = ui.render();
  const installCall = calls.find(c => c.endpoint === 'setup_install' && c.args?.agent === 'claude');
  assert.ok(installCall && installCall.args.optional_skills.includes('doubao-notify'));

  // 切到 Antigravity 页：即使此前已有 setupOverview，也不应抢跑漏勾已安装的 agy-notify 和 doubao-notify
  ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'setup-agent-tab' && n.props['data-agent'] === 'agy').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.deepEqual(checkedSkillNames(), ['claude-notify', 'codex-notify', 'agy-notify', 'doubao-notify']);
});
