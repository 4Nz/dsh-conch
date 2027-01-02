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
  const teamSettings = entries.find(e => e.options.name === "settings.section" && e.options.id === "team-relay");
  assert.equal(teamSettings, undefined, "前端默认屏蔽 TeamRelay 设置页入口");
  const conchSettings = entries.find(e => e.options.name === "settings.section" && e.options.id === "agent-relay-settings");
  assert.ok(conchSettings, "Conch 应注册到 DSH 主设置弹窗");
  assert.equal(conchSettings.options.label(), "Conch 海螺");
  assert.ok(entries.some(e => e.options.name === "settings.section.icon" && e.options.id === "agent-relay-settings"));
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
  assert.equal(panelIcon.options.label(), 'Conch 海螺');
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
  assert.equal(disposed, 13);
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
 nodes(tree).find(n=>n.type==='button'&&n.props['data-dsh-part']==='panel-tab'&&n.props['data-tab']==='setup').props.onClick();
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
  ui.nodes(tree).find(n=>n.type==='button'&&n.props['data-dsh-part']==='panel-tab'&&n.props['data-tab']==='setup').props.onClick();
  tree=ui.render();await ui.flush();tree=ui.render();
  ui.nodes(tree).find(n=>n.type==='button'&&n.props['data-dsh-part']==='setup-agent-tab'&&n.props['data-agent']==='claude').props.onClick();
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

test('订阅列表极简展示单行，详情抽屉按主动订阅与主动通知区分操作和检查文案',async()=>{
 let plugin,cursor=0;const states=[],effects=[];
 const react={createElement:(type,props,...children)=>({type,props:props??{},children:children.flat(Infinity).filter(x=>x!==null&&x!==false&&x!==undefined)}),
 useState(initial){const i=cursor++;if(!(i in states))states[i]=initial;return[states[i],v=>{states[i]=typeof v==='function'?v(states[i]):v;}];},
 useRef(initial){const i=cursor++;return states[i]??=({current:initial});},
 useEffect(run,deps){const i=cursor++;if(!states[i]||deps.some((d,j)=>d!==states[i][j])){states[i]=deps;effects.push(run);}}};
 runInNewContext(readFileSync(new URL('../../lib/client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load(e){plugin=entryFactory(e,react);}}}});
 function entryFactory(e,r){return e.factory(()=>r);}
 const now=Date.now();
 const base={agent:'claude',max_consecutive_failures:3,consecutive_failures:0,max_lifetime_seconds:3600,last_checked_at:null,last_check_status:null,schedule_task_id:null,notification:null,created_at:now-60_000,expires_at:now+3_600_000};
 const items=[
  {...base,id:'push-active',type:'push',external_session_id:'ext-1',external_session_title:'通知中的会话',status:'active',dsh_session_id:'dsh-1'},
  {...base,id:'push-ended',type:'push',external_session_id:'ext-2',external_session_title:'已结束的通知',status:'ended',end_reason:'delivered',dsh_session_id:null},
  {...base,id:'poll-active',type:'poll',external_session_id:'ext-3',external_session_title:'检查中的会话',status:'active',dsh_session_id:'dsh-3',schedule_task_id:'relay-poll-1',last_checked_at:now-30_000,last_check_status:'success'},
  {...base,id:'poll-ready-missing',type:'poll',external_session_id:'ext-5',external_session_title:'规划状态缺频率',status:'active',dsh_session_id:'dsh-5',planning_state:'ready',selected_interval_seconds:null},
  {...base,id:'poll-ended',type:'poll',external_session_id:'ext-4',external_session_title:'已结束的检查',status:'ended',end_reason:'completed',dsh_session_id:'dsh-4'},
 ];
 const rpc={async call(_channel,method){return{ok:true,value:method.endsWith('/agents')?[]:method.endsWith('/list')?{items,next_cursor:null}:method.endsWith('/events')?{items:[],next_sequence:null}:{}};}};
 const nodes=tree=>[tree,...tree.children.filter(x=>typeof x==='object').flatMap(nodes)];
 const render=()=>{cursor=0;return plugin.AgentRelayPanel({rpc,openSession(){}});};
 const flush=async()=>{for(const run of effects.splice(0))run();await new Promise(r=>setImmediate(r));};
 let tree=render();await flush();tree=render();
 assert.equal(nodes(tree).some(n=>n.type==='table'),false,'主列表不再渲染横向滚动宽表');
 const rows=nodes(tree).filter(n=>n.props?.['data-dsh-part']==='subscription-row');
 assert.equal(rows.length,5);
 const openRow=async(title)=>{
  const row=nodes(tree).find(n=>n.props?.['data-dsh-part']==='subscription-row'&&nodes(n).some(x=>Array.isArray(x.children)&&x.children.includes(title)));
  assert.ok(row,title);
  row.props.onClick();tree=render();await flush();tree=render();
 };
 const drawerButtons=()=>nodes(tree).filter(n=>n.type==='button').map(b=>b.children.filter(x=>typeof x==='string').join(''));
 const drawerText=()=>nodes(tree).flatMap(n=>n.children.filter(c=>typeof c==='string')).join(' ');
 await openRow('通知中的会话');
 assert.ok(!drawerButtons().includes('立即检查'));
 assert.ok(drawerText().includes('等待外部推送'));
 assert.ok(drawerText().includes('不适用（主动通知）'));
 await openRow('已结束的通知');
 assert.ok(!drawerButtons().includes('重新订阅'));
 assert.equal(drawerButtons().includes('打开 DSH 接收会话'),false);
 await openRow('检查中的会话');
 assert.ok(drawerButtons().includes('立即检查'));
 assert.ok(drawerText().includes('尚未选择频率'));
 await openRow('规划状态缺频率');
 assert.ok(drawerText().includes('待 DSH 规划'));
 assert.ok(!drawerText().includes('频率已规划'));
 await openRow('已结束的检查');
 assert.ok(drawerButtons().includes('重新订阅'));
});

test('前置安装按服务端登记渲染新 Skill，待接入禁选，切换 Agent 清空选择', async () => {
 const calls = [];
 const rpc = { async call(_c, method, args) {
  const endpoint = method.split('/').at(-1); calls.push({ endpoint, args });
  return { ok: true, value: endpoint === 'list' ? { items: [] } : endpoint === 'agents' ? [] : { overall: 'ok', items: [], next_steps: [], optional_skills: [{name:'new-agent-notify',label:'新 Agent',available:true},{name:'pending-agent-notify',label:'待适配 Agent',available:false,reason:'待接入'}] } };
 } };
 const ui = clientHarness(rpc); let tree = ui.render(); await ui.flush(); tree = ui.render();
 ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'panel-tab' && n.props['data-tab'] === 'setup').props.onClick();
 tree = ui.render(); await ui.flush(); tree = ui.render();
 ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'setup-agent-tab' && n.props['data-agent'] === 'claude').props.onClick();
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
 let plugin, cursor = 0; const states = [], effects = [], timers = [], timerIntervals = [], opened = [];
 const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== null && x !== false && x !== undefined) }),
  useState(initial) { const i = cursor++; if (!(i in states)) states[i] = initial; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; },
  useRef(initial) { const i = cursor++; return states[i] ??= { current: initial }; },
  useEffect(run, deps) { const i = cursor++; if (!states[i] || deps.some((d, j) => d !== states[i][j])) { states[i] = deps; effects.push(run); } },
 };
 runInNewContext(readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8'), {
  window: { confirm: extra.confirm, __ModuleLoader__: { load(e) { plugin = e.factory(() => react); } } },
  setInterval(run, ms) { timers.push(run); timerIntervals.push(ms); return timers.length; }, clearInterval() {}, ...extra,
 });
 const nodes = tree => [tree, ...tree.children.filter(x => typeof x === 'object').flatMap(nodes)];
 const render = () => { cursor = 0; return plugin.AgentRelayPanel({ rpc, openSession(id) { opened.push(id); } }); };
 const flush = async () => { for (const run of effects.splice(0)) run(); await new Promise(r => setImmediate(r)); };
 return { nodes, render, flush, timers, timerIntervals, opened, mountSettings() {
  let settings;
  plugin.apply({
   slots: {
    inject(_name, run) { return run(); },
    register(options, component) {
     if (options.name === 'settings.section' && options.id === 'agent-relay-settings')
       settings = () => component(options.inject());
     return () => {};
    },
   },
   connection: { rpc }, uiWorkspace: { openSession() {} },
  });
  return () => { cursor = 0; return settings(); };
 }, mountIcon(iconProps = {}) {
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
 assert.ok(text().includes('待核对'));
 nodes(tree).find(n=>n.props?.['data-dsh-part']==='subscription-row'&&nodes(n).some(x=>Array.isArray(x.children)&&x.children.includes('原关注会话'))).props.onClick();tree=ui.render();await ui.flush();tree=ui.render();
 assert.ok(text().includes('关注中'));assert.ok(text().includes('待 DSH 规划'));assert.ok(text().includes('尚未选择频率'));assert.ok(text().includes('投递未知，待人工核对'));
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
 const openSubRow=()=>{nodes(tree).find(n=>n.props?.['data-dsh-part']==='subscription-row'&&nodes(n).some(x=>Array.isArray(x.children)&&x.children.includes('原关注会话'))).props.onClick();tree=ui.render();};
 openSubRow();await ui.flush();tree=ui.render();
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('重新订阅')).props.onClick();await ui.flush();tree=ui.render();
 const renew=calls.find(c=>c.endpoint==='subscribe').args;
 assert.equal(renew.topic,'等待审查完成');assert.equal('dsh_session_id' in renew,false);assert.equal('max_lifetime_seconds' in renew,false);assert.equal('check_interval_seconds' in renew,false);
 openSubRow();await ui.flush();tree=ui.render();
 await nodes(tree).find(n=>n.type==='button'&&n.children.includes('暂停接收 Agent 消息')).props.onClick();await ui.flush();tree=ui.render();
 assert.equal(calls.find(c=>c.endpoint==='mute').args.muted,true);assert.equal(calls.some(c=>c.endpoint==='stop'),false);
 sub={...sub,status:'active'};nodes(tree).find(n=>n.type==='button'&&n.children.includes('刷新')).props.onClick();await ui.flush();tree=ui.render();
 openSubRow();await ui.flush();tree=ui.render();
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
 assert.equal(expanded.props.style.width, '20px');
 assert.equal(expanded.props.style.height, '20px');
 assert.equal(expanded.children.at(-1).props.width, '20');
 const collapsed = iconComponent({ rpc, size: 18, active: true });
 assert.equal(collapsed.props.style.width, '20px');
 assert.equal(collapsed.children.at(-1).props.height, '20');
 const fallback = iconComponent({ rpc });
 assert.equal(fallback.props.style.width, '20px');
 assert.equal(fallback.props.style.flexShrink, 0);
 assert.equal(fallback.props.title, 'Conch 海螺');
 const glyph = fallback.children.at(-1);
 assert.equal(glyph.props.viewBox, '0 0 16 16');
 assert.equal(glyph.props.stroke, 'currentColor');
 assert.equal(glyph.children.length, 1, '图标使用单一旋转组保持 45 度方向');
 const iconGroups = glyph.children[0].children;
 assert.equal(iconGroups.length, 2, '扇贝与声波使用独立旋转组');
 assert.equal(iconGroups[0].props.transform, 'rotate(45 8 8)');
 assert.equal(iconGroups[1].props.transform, 'rotate(-45 8 8)');
 assert.equal(iconGroups[0].children.length, 3, '扇贝轮廓与两道放射纹');
 assert.equal(iconGroups[1].children.length, 2, '第一版方向的两道声波');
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
 let tree = ui.render(); await ui.flush(); tree = ui.render();
 ui.nodes(tree).find(n=>n.props?.['data-dsh-part']==='subscription-row').props.onClick();
 tree = ui.render(); await ui.flush(); tree = ui.render();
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
  ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'panel-tab' && n.props['data-tab'] === 'setup').props.onClick();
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
  ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'panel-tab' && n.props['data-tab'] === 'setup').props.onClick();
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
  ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'panel-tab' && n.props['data-tab'] === 'setup').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'setup-agent-tab' && n.props['data-agent'] === 'claude').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();

  // 左侧导航应包含 7 个独立 Agent（含 Grok、豆包与 WorkBuddy）
  const navAgents = ui.nodes(tree)
    .filter(n => n.props?.['data-dsh-part'] === 'setup-agent-tab')
    .map(n => n.props['data-agent']);
  assert.deepEqual(navAgents, ['claude', 'codex', 'agy', 'hermes', 'grok', 'doubao', 'workbuddy']);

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

  // 已切到独立「豆包」页签：展示简洁的网页登录状态区与极简轻提示，不再渲染冗余补装矩阵，不调用 setup_check("doubao")
  assert.equal(calls.some(c => c.endpoint === 'setup_check' && c.args?.agent === 'doubao'), false);
  assert.ok(ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'doubao-auth-guide'));
  assert.equal(ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'doubao-distribution'), undefined, '豆包独立页不应再展示冗余补装矩阵');
  const doubaoWebText = ui.nodes(tree).flatMap(n => n.children.filter(c => typeof c === 'string')).join(' ');
  assert.match(doubaoWebText, /在其他 Agent 页签勾选 doubao-notify 即可调用豆包/);
  const loginBtns = ui.nodes(tree).filter(n => n.type === 'button' && n.children.includes('登录豆包'));
  assert.equal(loginBtns.length, 1, '豆包页常规态只应在底部操作栏渲染一个「登录豆包」按钮');

  // 切到 Antigravity 页：即使此前已有 setupOverview，也不应抢跑漏勾已安装的 agy-notify 和 doubao-notify
  ui.nodes(tree).find(n => n.type === 'button' && n.props['data-dsh-part'] === 'setup-agent-tab' && n.props['data-agent'] === 'agy').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.deepEqual(checkedSkillNames(), ['claude-notify', 'codex-notify', 'agy-notify', 'doubao-notify']);
});

test("接力分页按页替换，跳页、刷新、筛选与更改每页条数保留正确的位置", async () => {
  const calls = [];
  let indexed = true, fail = false, total = 23;
  const ui = clientHarness({ async call(_, method, args) {
    if (!method.endsWith("/relay_records")) return { ok: true, value: method.endsWith("/agents") ? [] : { items: [] } };
    calls.push(args);
    if (fail) return { ok: false, error: { message: "加载记录失败" } };
    const count = args.filter === "warn" ? 2 : total;
    const start = args.cursor?.created_at ?? 0;
    const following = [];
    for (let i = start + args.limit; i < count; i += args.limit) following.push({ key: "k" + i, created_at: i });
    const items = Array.from({ length: Math.min(args.limit, count - start) }, (_, i) => ({
      id: "message-" + (start + i), kind: "message", source_agent: "dsh", target_agent: "codex",
      summary: "接力任务 " + (start + i + 1), created_at: 5000 - start - i, updated_at: 9000 + i,
      status: args.filter === "warn" ? "failed" : "sent",
    }));
    return { ok: true, value: {
      items, counts: { all: total, warn: 2, sent: total - 2, running: 0, done: 0 },
      next_cursor: following[0] ?? null,
      ...(indexed && args.include_page_cursors ? { following_cursors: following } : {}),
    } };
  } }, { document: { visibilityState: "visible" } });
  let tree = ui.render();
  const settle = async () => { tree = ui.render(); await ui.flush(); tree = ui.render(); };
  const button = name => ui.nodes(tree).find(n => n.type === "button" && n.children.includes(name));
  const select = label => ui.nodes(tree).find(n => n.type === "select" && n.props["aria-label"] === label);
  const rows = () => ui.nodes(tree).filter(n => n.props.className === "row-title").map(n => n.children[0]);
  const click = async name => { button(name).props.onClick(); await settle(); };
  await settle();
  ui.nodes(tree).find(n => n.props["data-tab"] === "relay").props.onClick();
  await settle();
  assert.equal(rows().length, 10);
  assert.equal(button("上一页").props.disabled, true);
  assert.equal(button("加载更多"), undefined);
  assert.equal(select("跳转到接力页").children.length, 3);
  await ui.timers.at(-1)();
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1).cursor, null);
  select("跳转到接力页").props.onChange({ target: { value: "3" } });
  await settle();
  assert.equal(calls.length, 3, "直接跳页只请求一次");
  assert.deepEqual(rows(), ["接力任务 21", "接力任务 22", "接力任务 23"]);
  assert.equal(button("下一页").props.disabled, true);
  await click("上一页");
  assert.equal(rows()[0], "接力任务 11");
  await click("刷新");
  assert.equal(calls.at(-1).cursor.key, "k10");
  assert.equal(select("跳转到接力页").props.value, 2);
  fail = true;
  await click("下一页");
  assert.equal(rows()[0], "接力任务 11", "请求失败仍显示原页");
  fail = false;
  await click("需关注");
  assert.equal(calls.at(-1).cursor, null);
  assert.equal(calls.at(-1).filter, "warn");
  assert.equal(rows().length, 2);
  await click("全部");
  await click("下一页");
  select("每页接力任务数").props.onChange({ target: { value: "20" } });
  await settle();
  assert.equal(calls.at(-1).cursor, null);
  assert.equal(rows().length, 20);
  await click("下一页");
  await click("回到最新");
  assert.equal(rows()[0], "接力任务 1");
  indexed = false;
  await click("刷新");
  assert.equal(select("跳转到接力页"), undefined);
  await click("下一页");
  assert.equal(rows().length, 3, "旧服务端仍可前后翻页");
  total = 20;
  await click("刷新");
  assert.equal(rows().length, 20, "尾页清空后回到第一页");
  assert.equal(button("上一页").props.disabled, true);
});

test("接力标题隐藏会话编号与 Markdown，保留分组上下文和详情原文", async () => {
  const base = {
    kind: "message", source_agent: "agy", target_agent: "codex", status: "sent",
    source_session_id: "abcdef12-3456-7890-1234-123456789012",
    source_title: "会话 abcdef12…", target_title: null, cwd: "/workspace/示例项目",
    updated_at: Date.now(), created_at: Date.now(),
  };
  const summary = "## 评审结论 **可进入下一轮**。详细步骤请查看记录。";
  const items = [
    { ...base, id: "a", target_session_id: "task-1", trace_id: "trace-title", trace_title: "前端评审任务", summary },
    { ...base, id: "b", target_session_id: "task-2", trace_id: "trace-title", trace_title: "前端评审任务", target_title: "检查交付清单", summary: "忽略此摘要", status: "rejected" },
    { ...base, id: "c", source_session_id: null, target_session_id: "123abc45-9234", target_title: "123abc45...", summary: "" },
    { ...base, id: "d", source_session_id: null, target_session_id: "task-4", target_title: "**结论：先做第一步。** 然后继续", summary: "" },
  ];
  const ui = clientHarness({ async call(channel, method) {
    return { ok: true, value: method.endsWith("/relay_records") ? { items } : method.endsWith("/agents") ? [] : { items: [] } };
  } });
  let tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find(node => node.props["data-tab"] === "relay").props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find(node => node.props["data-dsh-part"] === "relay-toggle").props.onClick();
  tree = ui.render();
  const titles = ui.nodes(tree).filter(node => node.props.className?.includes("row-title")).map(node => node.children[0]);
  assert.ok(ui.nodes(tree).some(node => node.children.includes("前端评审任务")));
  assert.deepEqual(titles, ["前端评审任务", "评审结论：可进入下一轮", "忽略此摘要", "示例项目 · 会话消息", "结论：先做第一步"]);
  ui.nodes(tree).find(node => node.props["data-dsh-part"] === "relay-branch").props.onClick();
  tree = ui.render();
  assert.ok(ui.nodes(tree).some(node => node.children.includes(summary)));
  assert.ok(ui.nodes(tree).some(node => node.children.includes(base.source_session_id)));
});

test("同方向同名的不同请求补发起时间，只有一条的任务保留简洁副标题", async () => {
  const items = ["检查数据", "检查数据", "检查标题"].map((summary, index) => ({
    id: "m" + index, request_id: "r" + index, summary, source_agent: "unknown", target_agent: "claude",
    kind: "message", status: "sent", created_at: 1000 * (index + 1), updated_at: 4000 - index,
  }));
  const ui = clientHarness({ async call(_, method) {
    return { ok: true, value: method.endsWith("/relay_records") ? { items } : method.endsWith("/agents") ? [] : { items: [] } };
  } });
  ui.render(); await ui.flush();
  ui.nodes(ui.render()).find(n => n.props["data-tab"] === "relay").props.onClick();
  ui.render(); await ui.flush();
  const nodes = ui.nodes(ui.render());
  const extra = nodes.filter(n => n.props.className === "relay-context").map(n => n.props.title);
  assert.equal(extra.length, 2);
  assert.notEqual(extra[0], extra[1]);
  assert.ok(extra.every(s => s.includes("发起")));
  assert.ok(nodes.some(n => n.children.includes("来源未知")));
});

test("接力树在最后一个分支处终止主干，点击下游只展示一份短任务与各阶段事实", async () => {
  const base = {
    kind: "message", trace_id: "t", trace_title: "检查多端流程", source_agent: "dsh",
    source_session_id: "A", target_agent: "codex", status: "sent", delivery_status: "sent",
    created_at: 100, updated_at: 200,
  };
  const items = [
    { ...base, id: "b", request_id: "r1", target_session_id: "B", summary: "检查界面" },
    { ...base, id: "c", request_id: "r2", target_agent: "agy", target_session_id: "C", summary: "检查存储" },
    { ...base, id: "d", request_id: "r3", source_agent: "agy", source_session_id: "C",
      target_agent: "claude", target_session_id: "D", parent_request_id: "r2", summary: "验证迁移",
      status: "replied", execution_status: "completed", reply_status: "sent", reply_summary: "验证通过", reply_at: 250 },
  ];
  const ui = clientHarness({ async call(_, method) {
    return { ok: true, value: method.endsWith("/relay_records") ? { items } : method.endsWith("/agents") ? [] : { items: [] } };
  } });
  ui.render(); await ui.flush();
  ui.nodes(ui.render()).find(n => n.props["data-tab"] === "relay").props.onClick();
  ui.render(); await ui.flush();
  ui.nodes(ui.render()).find(n => n.props["data-dsh-part"] === "relay-toggle").props.onClick();
  const rows = ui.nodes(ui.render()).filter(n => n.props["data-dsh-part"] === "relay-branch");
  assert.deepEqual(rows.map(n => n.props["data-depth"]), [0, 0, 1]);
  assert.deepEqual(rows.map(row => ui.nodes(row).filter(n => n.props.className === "branch-guide").length), [1, 0, 0]);
  rows[2].props.onClick();
  const drawer = ui.nodes(ui.render()).find(n => n.props.title === "接力详情");
  assert.ok(ui.nodes(drawer).some(n => n.type === "h3" && n.children.includes("验证迁移")));
  assert.ok(!ui.nodes(drawer).some(n => n.children.includes("任务内容")));
  const stages = ui.nodes(drawer).find(n => n.props.className === "relay-stages");
  for (const label of ["投递", "已送达", "执行", "已完成", "回传", "已回传"])
    assert.ok(ui.nodes(stages).some(n => n.children.includes(label)), label);
});

test('原生 Conch 设置提供项目外链，清理开关和保留期仅在保存后生效', async () => {
  const saved = { format: 1, auto_cleanup: true, relay_retention_days: 30, subscription_retention_days: 7 };
  const writes = [];
  const ui = clientHarness({ async call(_channel, method, payload) {
    if (method === 'agent-relay/agent_aliases') return { ok: true, value: { agents: {} } };
    if (method === 'agent-relay/cleanup_settings') return { ok: true, value: saved };
    writes.push({ method, payload });
    return { ok: true, value: { ...saved, ...payload } };
  } });
  const render = ui.mountSettings();
  const links = ui.nodes(render()).filter(n => n.type === 'a');
  assert.deepEqual(links.map(n => n.props.href), [
    'https://github.com/4Nz/dsh-conch', 'https://github.com/4Nz/dsh-conch/issues/new',
  ]);
  for (const link of links) {
    assert.equal(link.props.target, '_blank');
    assert.equal(link.props.rel, 'noopener noreferrer');
  }
  await ui.flush();
  const node = predicate => ui.nodes(render()).find(predicate);
  const field = label => node(n => n.props['aria-label'] === label);
  const save = () => node(n => n.children.includes('保存清理设置'));
  assert.equal(field('自动清理历史').props.role, 'switch');
  assert.equal(save().props.disabled, true);
  field('自动清理历史').props.onChange({ target: { checked: false } });
  assert.equal(save().props.disabled, false);
  field('自动清理历史').props.onChange({ target: { checked: true } });
  assert.equal(save().props.disabled, true);
  field('接力记录保留期').props.onChange({ target: { value: '60' } });
  field('订阅记录保留期').props.onChange({ target: { value: '14' } });
  assert.ok(node(n => n.children.some(c => typeof c === 'string' && c.includes('仍按已保存的 7 天'))));
  assert.equal(writes.length, 0);
  save().props.onClick();
  await ui.flush();
  assert.deepEqual(writes.map(({ method }) => method), ['agent-relay/cleanup_settings_save']);
  assert.deepEqual({ ...writes[0].payload }, { auto_cleanup: true, relay_retention_days: 60, subscription_retention_days: 14 });
  assert.equal(save().props.disabled, true);
});

test('昵称在变更行提示重名，保留内置名称，只有有效改动才能保存', async () => {
  const { defaultAgentAliasConfig } = await import('../../lib/services/agent-aliases.js');
  const saves = [];
  const ui = clientHarness({ async call(_channel, method, payload) {
    if (method === 'agent-relay/agent_aliases') return { ok: true, value: defaultAgentAliasConfig() };
    if (method === 'agent-relay/agent_aliases_save') {
      saves.push(payload);
      return { ok: true, value: payload };
    }
    return { ok: false, error: { message: '未配置' } };
  } });
  const render = ui.mountSettings();
  render(); await ui.flush();
  const nodes = () => ui.nodes(render());
  const field = label => nodes().find(n => n.props['aria-label'] === label);
  const save = () => nodes().find(n => n.children.includes('保存昵称'));
  const edit = (label, value) => field(label).props.onChange({ target: { value }, nativeEvent: {} });
  const errors = label => {
    const row = nodes().find(n => n.props.className === 'alias-editor-row' &&
      n.children.some(c => c.props?.['aria-label'] === label + ' 主昵称'));
    return ui.nodes(row).filter(n => n.props.role === 'alert').map(n => n.children[0]);
  };
  assert.equal(save().props.disabled, true);
  edit('DSH 主昵称', '哈基米');
  assert.deepEqual(errors('DSH'), ['“哈基米”已由 Antigravity 使用']);
  assert.deepEqual(errors('Antigravity'), []);
  assert.equal(save().props.disabled, true);
  edit('DSH 主昵称', ' 大肥鱼 ');
  assert.deepEqual(errors('DSH'), []);
  assert.equal(save().props.disabled, true);
  edit('Codex 主昵称', 'hERmes');
  assert.deepEqual(errors('Codex'), ['“hERmes”已由 Hermes 使用']);
  assert.equal(save().props.disabled, true);
  edit('Codex 主昵称', 'Codex');
  nodes().find(n => n.props['aria-label']?.startsWith('编辑 DSH 别名')).props.onClick();
  edit('DSH 别名', 'Antigravity');
  assert.deepEqual(errors('DSH'), ['“Antigravity”已由 Antigravity 使用']);
  assert.equal(save().props.disabled, true);
  edit('DSH 别名', '蓝鲸');
  assert.equal(save().props.disabled, true);
  edit('DSH 别名', '泡泡鱼');
  assert.equal(save().props.disabled, false);
  edit('Codex 主昵称', '泡泡鱼');
  assert.equal(errors('DSH').length, 1);
  assert.equal(errors('Codex').length, 1);
  assert.equal(save().props.disabled, true);
  edit('Codex 主昵称', 'Codex');
  save().props.onClick(); await ui.flush();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].agents.dsh.aliases.at(-1), '泡泡鱼');
  assert.equal(save().props.disabled, true);
});

test('跨窗口手动清理在弹窗前及确认后都核对保留期，保留本地草稿，不自动重试', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openRelayStore } = await import('../../lib/storage/index.js');
  const { subscription } = await import('../storage/helpers.js');
  const { createCleanupSettingsStore } = await import('../../lib/services/cleanup-settings.js');
  const { createRelayService } = await import('../../lib/services/relay.js');
  const dataDir = mkdtempSync(join(tmpdir(), 'conch-cleanup-ui-'));
  const store = openRelayStore({ dataDir });
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const settings = createCleanupSettingsStore(join(dataDir, 'cleanup-settings.json'));
  const changeDays = days => settings.save({ subscription_retention_days: days });
  changeDays(14);
  const time = Date.now() - 10 * 86400000;
  store.subscriptions.create({ ...subscription('old', 'push'), created_at: time, updated_at: time });
  const relay = createRelayService({ store, cleanupSettings: settings });
  const attempts = [], confirmations = [];
  let confirm = () => false;
  const ui = clientHarness({ async call(_channel, method, payload) {
    if (method === 'agent-relay/cleanup_subscriptions') attempts.push(payload.retention_days);
    return relay.call(method.slice('agent-relay/'.length), payload);
  } }, { confirm(text) { confirmations.push(text); return confirm(); } });
  const render = ui.mountSettings();
  render(); await ui.flush();
  const nodes = () => ui.nodes(render());
  const field = label => nodes().find(n => n.props['aria-label'] === label);
  const clean = async () => {
    nodes().find(n => n.children.includes('立即清理订阅')).props.onClick();
    await ui.flush();
  };
  field('自动清理历史').props.onChange({ target: { checked: false } });
  changeDays(7);
  await clean();
  assert.equal(confirmations.length, 0);
  assert.equal(field('订阅记录保留期').props.value, '7');
  assert.equal(field('自动清理历史').props.checked, false);
  assert.equal(settings.read().auto_cleanup, true);
  assert.ok(nodes().some(n => n.props.role === 'alert' && n.children[0].includes('未清理')));
  await clean(); // 取消
  assert.match(confirmations[0], /满 7 天/);
  assert.deepEqual(attempts, []);
  confirm = () => { changeDays(14); return true; };
  await clean();
  assert.deepEqual(attempts, [7]);
  assert.equal(field('订阅记录保留期').props.value, '14');
  assert.ok(nodes().some(n => n.props.role === 'alert' && n.children[0].includes('重新确认')));
  confirm = () => { changeDays(7); return true; };
  await clean();
  assert.match(confirmations.at(-1), /满 14 天/);
  assert.deepEqual(attempts, [7, 14]);
  assert.equal((await relay.call('cleanup_subscriptions', {})).ok, false);
  assert.ok(store.subscriptions.get('old'));
  field('订阅记录保留期').props.onChange({ target: { value: '60' } });
  confirm = () => true;
  await clean();
  assert.match(confirmations.at(-1), /满 7 天/);
  assert.deepEqual(attempts, [7, 14, 7]);
  assert.equal(store.subscriptions.get('old'), null);
  assert.equal(field('订阅记录保留期').props.value, '60');
});

test('原生设置中清理选项加载失败仍可展开别名，不显示不可用的手动清理操作', async () => {
  const ui = clientHarness({ async call(_channel, method) {
    if (method === 'agent-relay/agent_aliases')
      return { ok: true, value: { agents: { dsh: { display_name: 'DSH', aliases: ['鲸鱼'] } } } };
    return { ok: false, error: { message: '读取维护设置失败' } };
  } });
  const render = ui.mountSettings();
  render();
  await ui.flush();
  const nodes = ui.nodes(render());
  assert.ok(nodes.some(n => n.props.role === 'alert' && n.children.includes('读取维护设置失败')));
  assert.ok(!nodes.some(n => n.children.includes('立即清理订阅')));
  nodes.find(n => n.props.className === 'alias-preview').props.onClick();
  assert.ok(ui.nodes(render()).some(n => n.props['aria-label'] === 'DSH 别名'));
});

test('极简三页签面板：展示项目外链，接力页支持 1 拖多树状分组，配置页支持昵称保存', async () => {
  const calls = [];
  const aliasSnapshot = {
    format: 1,
    file: '/tmp/agent-aliases.json',
    summary: '大肥鱼 = DSH',
    conflicts: [],
    agents: {
      dsh: { display_name: '大肥鱼', aliases: ['蓝鲸'] },
      agy: { display_name: '哈基米', aliases: ['反重力'] },
      claude: { display_name: 'Claude', aliases: ['CC'] },
      codex: { display_name: 'Codex', aliases: [] },
      hermes: { display_name: 'Hermes', aliases: [] },
      grok: { display_name: 'Grok', aliases: ['格罗克'] },
      doubao: { display_name: '豆包', aliases: [] },
      workbuddy: { display_name: 'WorkBuddy', aliases: [] },
    },
  };
  const relayRecords = [
    {
      id: 'job:codex:1',
      request_id: 'req-codex',
      kind: 'launch',
      source_agent: 'agy',
      source_session_id: 'src-1',
      source_title: '海螺侧栏与 UI 改版',
      trace_id: 'parallel-review',
      trace_title: '海螺 UI 并行评审',
      target_agent: 'codex',
      target_session_id: 'codex-1',
      target_title: '评审海螺 UI 样式',
      cwd: '/repo',
      mode: 'desktop',
      cli_command: 'codex resume codex-1',
      status: 'running',
      summary: '评审样式与布局',
      reply_summary: null,
      error: null,
      created_at: Date.now() - 60_000,
      updated_at: Date.now() - 30_000,
    },
    {
      id: 'msg:claude:1',
      request_id: 'req-claude',
      kind: 'message',
      source_agent: 'agy',
      source_session_id: 'src-1',
      source_title: '海螺侧栏与 UI 改版',
      trace_id: 'parallel-review',
      trace_title: '海螺 UI 并行评审',
      target_agent: 'claude',
      target_session_id: 'claude-1',
      target_title: '审查前端安全边界',
      cwd: '/repo',
      mode: 'channel',
      cli_command: null,
      status: 'completed',
      summary: '检查注入边界',
      reply_summary: '未发现高危注入风险',
      error: null,
      created_at: Date.now() - 120_000,
      updated_at: Date.now() - 10_000,
    },
    {
      id: 'msg:single:1',
      request_id: 'req-single',
      kind: 'message',
      source_agent: 'claude',
      source_session_id: 'src-single',
      source_title: '单路联调',
      target_agent: 'dsh',
      target_session_id: 'dsh-1',
      target_title: '排查 502',
      cwd: null,
      mode: 'direct',
      cli_command: null,
      status: 'sent',
      summary: '已定位超时点',
      reply_summary: null,
      error: null,
      created_at: Date.now() - 180_000,
      updated_at: Date.now() - 150_000,
    },
  ];
  const rpc = {
    async call(_channel, method, args) {
      const endpoint = method.split('/').at(-1);
      calls.push({ endpoint, args });
      if (endpoint === 'list') return { ok: true, value: { items: [], next_cursor: null } };
      if (endpoint === 'agents') return { ok: true, value: [] };
      if (endpoint === 'relay_records') return { ok: true, value: { items: relayRecords } };
      if (endpoint === 'agent_aliases') return { ok: true, value: aliasSnapshot };
      if (endpoint === 'agent_aliases_save') {
        return {
          ok: true,
          value: { ...aliasSnapshot, agents: args.agents ?? aliasSnapshot.agents },
        };
      }
      if (endpoint === 'setup_check') return { ok: true, value: { overall: 'ok', items: [], next_steps: [] } };
      return { ok: true, value: {} };
    },
  };

  const ui = clientHarness(rpc);
  let tree = ui.render(); await ui.flush(); tree = ui.render();

  // 顶栏隐藏重复品牌图标，仅保留主导航和外链按钮
  assert.equal(ui.nodes(tree).some(n => n.props?.className === 'brand-mark'), false);
  const star = ui.nodes(tree).find(n => n.type === 'a' && n.props?.['data-dsh-part'] === 'star-link');
  assert.ok(star, '应渲染外链「点个 star」按钮');
  assert.equal(star.props.href, 'https://github.com/4Nz/dsh-conch');
  assert.equal(star.props.target, '_blank');
  const issue = ui.nodes(tree).find(n => n.type === 'a' && n.props?.['data-dsh-part'] === 'issue-link');
  assert.ok(issue, '应渲染 GitHub Issue 反馈入口');
  assert.equal(issue.props.href, 'https://github.com/4Nz/dsh-conch/issues/new');
  assert.equal(issue.props.target, '_blank');

  // 切换到「接力」Tab：1 拖多按发起会话折叠成 1 组 2 分支，单路显示为 1 条紧凑行
  ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'panel-tab' && n.props['data-tab'] === 'relay').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.equal(calls.some(c => c.endpoint === 'relay_records'), true);
  const groups = ui.nodes(tree).filter(n => n.props?.['data-dsh-part'] === 'relay-group');
  const singleRows = ui.nodes(tree).filter(n => n.props?.['data-dsh-part'] === 'relay-row');
  assert.equal(groups.length, 1, '同源 2 路接力应聚合为 1 个树状分组');
  ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'relay-toggle').props.onClick();
  tree = ui.render();
  const branches = ui.nodes(tree).filter(n => n.props?.['data-dsh-part'] === 'relay-branch');
  assert.equal(branches.length, 2, '1 拖多分组内应展示 2 条单行分支');
  assert.equal(singleRows.length, 1, '单路接力应精简为 1 行');
  const logos = root => ui.nodes(root).map(node => node.props['data-agent-logo']).filter(Boolean);
  assert.deepEqual(logos(singleRows[0]), ['claude', 'dsh']);

  // 点击分支打开只读详情抽屉，展示回传摘要
  const claudeBranch = branches.find(b => ui.nodes(b).some(x => x.children?.includes('审查前端安全边界')));
  claudeBranch.props.onClick();
  tree = ui.render();
  const detailText = ui.nodes(tree).flatMap(n => n.children.filter(c => typeof c === 'string')).join(' ');
  assert.ok(detailText.includes('未发现高危注入风险'));
  const detail = ui.nodes(tree).find(node => node.props.title === '接力详情');
  const direction = ui.nodes(detail).find(node => node.props.className === 'agent-direction');
  assert.equal(direction.props['aria-label'], 'Antigravity 接力给 Claude');
  assert.deepEqual(logos(direction), ['agy', 'claude']);

  relayRecords[1] = { ...relayRecords[1], reply_summary: '第二次核对通过' };
  ui.nodes(tree).find(node => node.children.includes('只读刷新')).props.onClick();
  await ui.flush(); tree = ui.render();
  assert.ok(ui.nodes(tree).some(node => node.children.includes('第二次核对通过')));
  relayRecords.splice(1, 1);
  ui.nodes(tree).find(node => node.children.includes('只读刷新')).props.onClick();
  await ui.flush(); tree = ui.render();
  assert.ok(ui.nodes(tree).some(node => node.children.some(child => typeof child === 'string' && child.includes('打开时的快照'))));
  ui.nodes(tree).find(node => node.children.includes('关闭')).props.onClick();
  tree = ui.render();
  const filterRelay = label => ui.nodes(tree).find(node => node.type === 'button' && node.children.includes(label));
  filterRelay('有结果').props.onClick();
  tree = ui.render();
  assert.equal(filterRelay('有结果').props['aria-pressed'], true);
  assert.equal(ui.nodes(tree).some(node => node.props['data-dsh-part'] === 'relay-row'), false);
  filterRelay('已送达').props.onClick();
  tree = ui.render();
  assert.equal(ui.nodes(tree).filter(node => node.props['data-dsh-part'] === 'relay-row').length, 1);

  // 切到「配置 -> 昵称与维护」，读取并保存昵称
  ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'panel-tab' && n.props['data-tab'] === 'setup').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.equal(
    ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'setup-general-tab').props['aria-pressed'],
    true,
    '从主导航进入配置时默认展示 Conch 自身的通用设置',
  );
  ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'setup-general-tab').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.equal(calls.some(c => c.endpoint === 'agent_aliases'), true);
  const editor = ui.nodes(tree).find(node => node.props.className === 'alias-editor-list');
  for (const part of ['star-link', 'issue-link'])
    assert.equal(ui.nodes(tree).filter(n => n.props['data-dsh-part'] === part).length, 1);
  assert.deepEqual(logos(editor), ['dsh', 'agy', 'claude', 'codex', 'hermes', 'grok', 'doubao', 'workbuddy']);
  for (const icon of ui.nodes(editor).filter(node => node.props['data-agent-logo'])) {
    assert.equal(icon.props['aria-hidden'], true);
    const graphic = icon.children[0];
    assert.ok(graphic.type === 'svg' || (graphic.type === 'img' && graphic.props.src.startsWith('data:image/')));
  }
  const dshDisplayInput = ui.nodes(tree).find(n => n.type === 'input' && n.props['aria-label'] === 'DSH 主昵称');
  assert.equal(dshDisplayInput.props.value, '大肥鱼');
  const preview = () => ui.nodes(tree).find(node => node.props.className === 'alias-preview');
  preview().props.onClick();
  tree = ui.render();
  dshDisplayInput.props.onChange({ target: { value: '大肥鱼Pro' } });
  tree = ui.render();
  const aliasField = () => ui.nodes(tree).find(node => node.props['aria-label'] === 'DSH 别名');
  const saveButton = () => ui.nodes(tree).find(node => node.type === 'button' && node.children.includes('保存昵称'));
  const typeAlias = (value, isComposing = false) => {
    aliasField().props.onChange({ target: { value }, nativeEvent: { isComposing } });
    tree = ui.render();
  };
  typeAlias('海浪', true);
  aliasField().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true } });
  tree = ui.render();
  assert.equal(aliasField().props.value, '海浪');
  typeAlias('海浪，Ocean、ocean,蓝鲸,大肥鱼Pro');
  assert.equal(aliasField().props.value, '');
  const extra = Array.from({ length: 17 }, (_, index) => `小鱼${index}`);
  typeAlias([...extra, '最后一个'].join('、'));
  assert.equal(saveButton().props.disabled, true);
  assert.ok(aliasField().props.value.endsWith('最后一个'));
  assert.equal(ui.nodes(tree).filter(node => node.props.className === 'alias-tag').length, 3);
  typeAlias('CC');
  assert.equal(saveButton().props.disabled, true);
  typeAlias('新别名');
  assert.equal(saveButton().props.disabled, false);
  ui.nodes(tree).find(node => node.props['data-tab'] === 'subscriptions').props.onClick();
  tree = ui.render(); await ui.flush();
  ui.nodes(tree).find(node => node.props['data-tab'] === 'setup').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.equal(aliasField().props.value, '新别名');
  await ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('保存昵称')).props.onClick();
  await ui.flush(); tree = ui.render();
  const saveCall = calls.find(c => c.endpoint === 'agent_aliases_save');
  assert.ok(saveCall && saveCall.args.agents.dsh.display_name === '大肥鱼Pro');
  assert.deepEqual([...saveCall.args.agents.dsh.aliases], ['蓝鲸', '海浪', 'Ocean', '新别名']);
  assert.equal(ui.nodes(preview()).filter(node => node.props.className === 'alias-chip').length, 3);
  assert.ok(ui.nodes(preview()).some(node => node.children.includes('+1')));
  preview().props.onClick();
  tree = ui.render();
  typeAlias(extra.slice(0, 16).join('、'));
  assert.equal(aliasField().props.readOnly, true);
  assert.equal(saveButton().props.disabled, false);
  assert.ok(ui.nodes(tree).some(node => node.children.includes('20/20')));
});

test('Grok 前置安装页：展示专属详情文案、未登录不误报安装失败、重复安装幂等且接力页正确识别 Grok', async () => {
  const calls = [];
  let loggedIn = false;
  let installed = false;
  const catalog = [
    { name: 'claude-notify', label: '向 Claude 接力', target_agent: 'claude', files: ['SKILL.md', 'send.mjs'], available: true, reason: null },
    { name: 'grok-notify', label: '向 Grok 接力（无头后台）', target_agent: 'grok', files: ['SKILL.md', 'send.mjs', 'start.mjs', 'directory.mjs'], available: true, reason: null },
  ];
  const makeGrokReport = (isInstall) => {
    const firstInstall = isInstall && !installed;
    if (isInstall) installed = true;
    const skillAction = firstInstall ? 'installed' : 'skipped';
    const items = [
      { key: 'grok', status: 'ok', action: isInstall ? 'skipped' : undefined, message: 'Grok CLI 1.0.97（无头模式，无需打开会话）' },
      loggedIn
        ? { key: 'grok_auth', status: 'ok', action: isInstall ? 'skipped' : undefined, message: '已检测到有效的 ~/.grok/auth.json 登录凭证' }
        : { key: 'grok_auth', status: 'missing', action: isInstall ? 'none' : undefined, message: '未检测到 ~/.grok/auth.json 或 XAI_API_KEY；请先在终端运行 grok login 完成登录' },
      { key: 'notification', status: installed ? 'ok' : 'missing', action: isInstall ? skillAction : undefined, message: '通知凭证已就绪' },
      { key: 'skill', status: installed ? 'ok' : 'missing', action: isInstall ? skillAction : undefined, message: 'dsh-notify 已安装' },
      { key: 'create-agent-notify', status: installed ? 'ok' : 'missing', action: isInstall ? skillAction : undefined, message: 'create-agent-notify 已安装' },
      { key: 'grok-notify', status: installed ? 'ok' : 'missing', action: isInstall ? skillAction : undefined, message: 'grok-notify 已安装' },
    ];
    return {
      agent: 'grok',
      overall: !loggedIn || !installed ? 'needs_action' : firstInstall ? 'changed' : 'ok',
      version: '1.0.97',
      items,
      optional_skills: catalog,
      installed_optional_skills: installed ? ['grok-notify'] : [],
      next_steps: loggedIn ? [] : ['Grok 尚未登录：请先在终端运行 grok login（或设置 XAI_API_KEY），完成后即可使用无头续接与新建任务'],
    };
  };
  const makeOverview = () => ({
    plugin_version: '0.4.4',
    previous_version: null,
    upgraded: false,
    dismissed: true,
    first_time: false,
    auto_synced_count: 0,
    needs_attention: false,
    show_banner: false,
    checked_at: Date.now(),
    agents: [
      {
        agent: 'grok',
        configured: installed,
        detected: true,
        overall: loggedIn && installed ? 'ok' : 'needs_action',
        version: '1.0.97',
        installed_optional_skills: installed ? ['grok-notify'] : [],
        outdated: [],
        missing: loggedIn ? [] : [{ key: 'grok_auth', status: 'missing', message: '未登录' }],
        conflict: [],
        updated_items: [],
        next_steps: [],
      },
    ],
    detected_agents: {
      grok: { installed: true, reason: 'Grok CLI 1.0.97' },
    },
  });

  const rpc = {
    async call(_c, method, args) {
      const endpoint = method.split('/').at(-1);
      calls.push({ endpoint, args });
      if (endpoint === 'agents') return { ok: true, value: [{ agent: 'grok', capabilities: { listSessions: true, snapshot: true, sendMessage: true, createSession: true } }] };
      if (endpoint === 'list') return { ok: true, value: { items: [], next_cursor: null } };
      if (endpoint === 'relay_records') {
        return {
          ok: true,
          value: {
            items: [
              { id: 'msg-grok-1', kind: 'message', source_agent: 'dsh', target_agent: 'grok', summary: '让 Grok 排查配置', status: 'sent', updated_at: 2000 },
            ],
            counts: { all: 1, warn: 0, sent: 1, running: 0, done: 0 },
            next_cursor: null,
          },
        };
      }
      if (endpoint === 'setup_overview') return { ok: true, value: makeOverview() };
      if (endpoint === 'setup_check') {
        if (args.agent === 'grok') return { ok: true, value: makeGrokReport(false) };
        return { ok: true, value: { agent: args.agent, overall: 'ok', version: '1.0.0', items: [], optional_skills: catalog, installed_optional_skills: [], next_steps: [] } };
      }
      if (endpoint === 'setup_install') {
        assert.equal(args.agent, 'grok');
        return { ok: true, value: makeGrokReport(true) };
      }
      return { ok: true, value: {} };
    },
  };

  const ui = clientHarness(rpc);
  const allText = () => ui.nodes(tree).flatMap(n => n.children.filter(c => typeof c === 'string')).join(' ');
  let tree = ui.render(); await ui.flush(); tree = ui.render();

  // 接力页应显示 Grok 而非「来源未知」
  ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'panel-tab' && n.props['data-tab'] === 'relay').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(allText().includes('Grok'));
  const grokRow = ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'relay-row');
  assert.equal(ui.nodes(grokRow).some(n => n.children.includes('来源未知')), false);

  // 切到配置页 -> Grok 标签
  ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'panel-tab' && n.props['data-tab'] === 'setup').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'setup-agent-tab' && n.props['data-agent'] === 'grok').props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();

  // 展开安装详情展示 Grok 专属文案，不回落到 Codex 文案，且展示待登录指引
  assert.ok(allText().includes('为 Grok 一次配好无头接入'));
  assert.equal(allText().includes('npm install -g @openai/codex'), false);
  assert.ok(ui.nodes(tree).some(n => n.props?.['data-dsh-part'] === 'grok-login-guide'));
  assert.ok(allText().includes('grok login'));
  assert.equal(ui.nodes(tree).some(n => n.props?.role === 'alert'), false);

  // 未登录状态下点击「安装 / 修复」：安装 Skill 成功，提示登录而非报红错
  ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('安装 / 修复')).props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.equal(ui.nodes(tree).some(n => n.props?.role === 'alert'), false, '未登录不得以 role=alert 误报为安装失败');
  const statusNode1 = ui.nodes(tree).find(n => n.props?.role === 'status');
  assert.ok(statusNode1 && statusNode1.children.join('').includes('grok login'));
  const grokTab = ui.nodes(tree).find(n => n.props?.['data-dsh-part'] === 'setup-agent-tab' && n.props['data-agent'] === 'grok');
  assert.ok(ui.nodes(grokTab).some(n => n.children.includes('待登录')));

  // 未登录状态下重复点击「安装 / 修复」：幂等提示登录，无红错
  ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('安装 / 修复')).props.onClick();
  await ui.flush(); tree = ui.render();
  assert.equal(ui.nodes(tree).some(n => n.props?.role === 'alert'), false);
  const statusNode2 = ui.nodes(tree).find(n => n.props?.role === 'status');
  assert.ok(statusNode2 && statusNode2.children.join('').includes('前置 Skill 与配置已就绪'));

  // 模拟登录后重新检查并再次执行安装：返回已就绪、无改动
  loggedIn = true;
  ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('检查安装状态')).props.onClick();
  await ui.flush(); tree = ui.render();
  assert.ok(allText().includes('已登录'));
  assert.equal(ui.nodes(tree).some(n => n.props?.['data-dsh-part'] === 'grok-login-guide'), false);
  ui.nodes(tree).find(n => n.type === 'button' && n.children.includes('重新检查并修复')).props.onClick();
  await ui.flush(); tree = ui.render();
  assert.equal(ui.nodes(tree).some(n => n.props?.role === 'alert'), false);
  const statusNode3 = ui.nodes(tree).find(n => n.props?.role === 'status');
  assert.ok(statusNode3 && statusNode3.children.join('').includes('无需改动，所有项已就绪'));
});

test("接力分组进行中不显示 0/N 已回传，且轮询按运行态退避并在打开抽屉时暂停", async () => {
  const base = {
    kind: "launch", trace_id: "trace-run", trace_title: "并行运行中任务", source_agent: "dsh",
    source_session_id: "S0", created_at: 1000, updated_at: 2000,
  };
  let runningMode = true;
  const ui = clientHarness({ async call(_, method) {
    if (!method.endsWith("/relay_records")) return { ok: true, value: method.endsWith("/agents") ? [] : { items: [] } };
    const items = runningMode
      ? [
          { ...base, id: "r1", request_id: "req-1", target_agent: "codex", target_session_id: "C1", status: "running", execution_status: "running", summary: "分支一" },
          { ...base, id: "r2", request_id: "req-2", target_agent: "claude", target_session_id: "C2", status: "running", execution_status: "running", summary: "分支二" },
        ]
      : [
          { ...base, id: "r1", request_id: "req-1", target_agent: "codex", target_session_id: "C1", status: "sent", delivery_status: "sent", summary: "分支一" },
          { ...base, id: "r2", request_id: "req-2", target_agent: "claude", target_session_id: "C2", status: "sent", delivery_status: "sent", summary: "分支二" },
        ];
    return {
      ok: true,
      value: {
        items,
        counts: runningMode
          ? { all: 1, running: 1, sent: 0, done: 0, warn: 0 }
          : { all: 1, running: 0, sent: 1, done: 0, warn: 0 },
        next_cursor: null,
      },
    };
  } }, { document: { visibilityState: "visible" } });

  let tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find(n => n.props["data-tab"] === "relay").props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  const parentRow = ui.nodes(tree).find(n => n.props["data-dsh-part"] === "relay-parent");
  const parentText = ui.nodes(parentRow).flatMap(n => n.children.filter(c => typeof c === "string")).join("");
  assert.ok(parentText.includes("进行中"), `应显示进行中，实际: ${parentText}`);
  assert.equal(parentText.includes("已回传"), false, "无结果时不得显示 0/2 已回传");
  assert.equal(ui.timerIntervals.at(-1), 15_000, "存在进行中任务时按 15 秒轮询");

  // 打开接力详情抽屉后不再新增后台轮询定时器
  const countBeforeDrawer = ui.timers.length;
  parentRow.props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.equal(ui.timers.length, countBeforeDrawer, "打开详情抽屉时应暂停自动轮询");
  // 关闭抽屉并切换到无进行中任务的列表，验证文案与 60 秒退避
  runningMode = false;
  ui.nodes(tree).find(n => n.type === "button" && n.children.includes("关闭")).props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find(n => n.type === "button" && n.children.includes("刷新")).props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  const sentRow = ui.nodes(tree).find(n => n.props["data-dsh-part"] === "relay-parent");
  const sentText = ui.nodes(sentRow).flatMap(n => n.children.filter(c => typeof c === "string")).join("");
  assert.ok(sentText.includes("0/2 有结果"), `已送达但无结果应显示 0/2 有结果，实际: ${sentText}`);
  assert.equal(sentText.includes("已回传"), false);
  assert.equal(ui.timerIntervals.at(-1), 60_000, "空闲无进行中任务时退避至 60 秒");
});


test("订阅和接力支持独立 Agent 多选、取消和清除，并重置分页", async () => {
  const calls = [];
  const ui = clientHarness({ async call(_, method, args) {
    calls.push({ method: method.split("/").at(-1), args });
    if (method.endsWith("/list")) return { ok: true, value: { items: [], next_cursor: { id: "next", created_at: 100 } } };
    if (method.endsWith("/relay_records")) return { ok: true, value: {
      items: [], counts: { all: 0, running: 0, sent: 0, done: 0, warn: 0 }, next_cursor: null,
    } };
    return { ok: true, value: method.endsWith("/agents") ? [] : { items: [] } };
  } });
  let tree;
  const settle = async () => { tree = ui.render(); await ui.flush(); tree = ui.render(); };
  const click = async label => {
    ui.nodes(tree).find(n => n.type === "button" && n.children.includes(label)).props.onClick();
    await settle();
  };
  const last = method => calls.filter(c => c.method === method).at(-1).args;
  await settle();
  await click("下一页");
  assert.ok(last("list").cursor);
  await click("Claude");
  await click("Codex");
  assert.deepEqual(Array.from(last("list").agents), ["claude", "codex"]);
  assert.equal(last("list").cursor, null);
  await click("Claude");
  assert.deepEqual(Array.from(last("list").agents), ["codex"]);
  ui.nodes(tree).find(n => n.props["data-tab"] === "relay").props.onClick();
  await settle();
  await click("Antigravity");
  await click("Codex");
  assert.deepEqual(Array.from(last("relay_records").agents), ["agy", "codex"]);
  assert.equal(last("relay_records").cursor, null);
  await click("全部 Agent");
  assert.deepEqual(Array.from(last("relay_records").agents), []);
  ui.nodes(tree).find(n => n.props["data-tab"] === "subscriptions").props.onClick();
  await settle();
  assert.equal(ui.nodes(tree).find(n => n.type === "button" && n.children.includes("Codex")).props["aria-pressed"], true);
  await click("清除筛选");
  assert.deepEqual(Array.from(last("list").agents), []);
});

test("接力详情手动核对走独立接口，普通刷新仅读取列表", async () => {
  const calls = [];
  const ui = clientHarness({ async call(_, method, args) {
    const endpoint = method.split("/").at(-1); calls.push({ endpoint, args });
    if (endpoint === "relay_records") return { ok: true, value: { items: [{
      id: "m-check", kind: "message", source_agent: "dsh", target_agent: "codex", summary: "核对任务",
      status: "sent", execution_status: "unknown", check_stopped: "请手动核对", can_check_progress: true,
      created_at: 100, updated_at: 100,
    }], counts: { all: 1, running: 0, sent: 0, done: 0, warn: 1 }, next_cursor: null } };
    return { ok: true, value: endpoint === "agents" ? [] : { items: [] } };
  } });
  let tree;
  const settle = async () => { tree = ui.render(); await ui.flush(); tree = ui.render(); };
  await settle();
  ui.nodes(tree).find(n => n.props["data-tab"] === "relay").props.onClick(); await settle();
  ui.nodes(tree).find(n => n.props["data-dsh-part"] === "relay-row").props.onClick(); await settle();
  ui.nodes(tree).find(n => n.type === "button" && n.children.includes("只读刷新")).props.onClick(); await settle();
  assert.equal(calls.filter(c => c.endpoint === "relay_check_progress").length, 0);
  await ui.nodes(tree).find(n => n.type === "button" && n.children.includes("手动核对进度")).props.onClick(); await settle();
  assert.equal(calls.filter(c => c.endpoint === "relay_check_progress").length, 1);
  assert.equal(calls.find(c => c.endpoint === "relay_check_progress").args.id, "m-check");
});

test("接力详情目标会话无标题时不产生前置空行", async () => {
  const ui = clientHarness({
    async call(_, method) {
      const endpoint = method.split("/").at(-1);
      if (endpoint === "relay_records") {
        return {
          ok: true,
          value: {
            items: [{
              id: "m-notitle",
              kind: "message",
              source_agent: "dsh",
              target_agent: "workbuddy",
              target_session_id: "local-assistant",
              target_title: null,
              summary: "测试消息",
              status: "sent",
              created_at: 100,
              updated_at: 100,
            }],
            counts: { all: 1, running: 0, sent: 1, done: 0, warn: 0 },
            next_cursor: null,
          },
        };
      }
      return { ok: true, value: endpoint === "agents" ? [] : { items: [] } };
    },
  });
  let tree;
  const settle = async () => { tree = ui.render(); await ui.flush(); tree = ui.render(); };
  await settle();
  ui.nodes(tree).find(n => n.props["data-tab"] === "relay").props.onClick();
  await settle();
  ui.nodes(tree).find(n => n.props["data-dsh-part"] === "relay-row").props.onClick();
  await settle();
  const dds = ui.nodes(tree).filter(n => n.type === "dd").map(n => n.children.join(""));
  assert.ok(dds.includes("local-assistant"));
  assert.ok(!dds.some(text => text.startsWith("\nlocal-assistant")));
});

test("WorkBuddy 订阅详情自动 inspect，编辑抽屉校验失败阈值，配置页有告警时优先定位待处理 Agent", async () => {
  const calls = [];
  const wbSub = {
    id: "sub-wb-1",
    type: "poll",
    agent: "workbuddy",
    external_session_id: "wb-local-1",
    external_session_title: "WorkBuddy 本地助理",
    external_cwd: null,
    dsh_session_id: "dsh-1",
    status: "active",
    topic: "跟踪进度",
    max_consecutive_failures: 3,
    consecutive_failures: 0,
    muted: false,
    pending_events: 0,
    decision_batch: null,
    created_at: 1000,
    updated_at: 1000,
  };
  const ui = clientHarness({
    async call(_, method, args) {
      const endpoint = method.split("/").at(-1);
      calls.push({ endpoint, args });
      if (endpoint === "agents") {
        return { ok: true, value: [{ agent: "workbuddy", capabilities: { snapshot: true, sendMessage: true } }] };
      }
      if (endpoint === "list") return { ok: true, value: { items: [wbSub], next_cursor: null } };
      if (endpoint === "events") return { ok: true, value: { items: [], next_sequence: null } };
      if (endpoint === "inspect") {
        return { ok: true, value: { runtime: "idle", closed: false, send_allowed: true, last_reply: "已就绪" } };
      }
      if (endpoint === "setup_overview") {
        return {
          ok: true,
          value: {
            plugin_version: "0.4.4",
            previous_version: null,
            upgraded: false,
            dismissed: false,
            first_time: false,
            auto_synced_count: 0,
            needs_attention: true,
            show_banner: true,
            checked_at: 1000,
            agents: [{
              agent: "claude",
              configured: true,
              detected: true,
              overall: "needs_action",
              version: "1.0.0",
              installed_optional_skills: [],
              outdated: [{ key: "skill", status: "outdated", message: "需更新" }],
              missing: [],
              conflict: [],
              updated_items: [],
              next_steps: [],
            }],
          },
        };
      }
      if (endpoint === "setup_check") {
        return { ok: true, value: { agent: args.agent, overall: "needs_action", version: "1.0.0", items: [], optional_skills: [], next_steps: [] } };
      }
      return { ok: true, value: {} };
    },
  });
  let tree;
  const settle = async () => { tree = ui.render(); await ui.flush(); tree = ui.render(); };
  await settle();

  // 1. 打开 WorkBuddy 订阅详情，应自动调用 inspect 并启用「发送消息」
  ui.nodes(tree).find(n => n.props["data-dsh-part"] === "subscription-row").props.onClick();
  await settle();
  assert.equal(calls.some(c => c.endpoint === "inspect" && c.args.agent === "workbuddy"), true);
  const sendBtn = ui.nodes(tree).find(n => n.type === "button" && n.children.includes("发送消息"));
  assert.equal(sendBtn.props.disabled, false);

  // 2. 打开「修改配置」，输入非法值 0 应禁用保存并显示错误提示
  ui.nodes(tree).find(n => n.type === "button" && n.children.includes("修改配置")).props.onClick();
  await settle();
  const failInput = ui.nodes(tree).find(n => n.type === "input" && n.props["aria-label"] === "连续失败阈值");
  failInput.props.onChange({ target: { value: "0" } });
  tree = ui.render();
  assert.equal(ui.nodes(tree).find(n => n.type === "button" && n.children.includes("保存")).props.disabled, true);
  assert.ok(ui.nodes(tree).some(n => n.props.role === "alert" && String(n.children).includes("1 到 100")));
  failInput.props.onChange({ target: { value: "5" } });
  tree = ui.render();
  assert.equal(ui.nodes(tree).find(n => n.type === "button" && n.children.includes("保存")).props.disabled, false);

  // 关闭抽屉后切到「配置」Tab，有待处理项时应优先定位到 claude 而非 general
  ui.nodes(tree).find(n => n.type === "button" && n.children.includes("取消")).props.onClick();
  await settle();
  ui.nodes(tree).find(n => n.props["data-tab"] === "setup").props.onClick();
  await settle();
  assert.equal(
    ui.nodes(tree).find(n => n.props["data-dsh-part"] === "setup-agent-tab" && n.props["data-agent"] === "claude").props["aria-pressed"],
    true,
  );
});
