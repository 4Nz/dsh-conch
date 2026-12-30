import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function clientHarness(rpc) {
  let plugin, cursor = 0;
  const states = [], effects = [], timers = [];
  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((x) => x !== null && x !== false && x !== undefined),
    }),
    useState(initial) {
      const i = cursor++;
      if (!(i in states)) states[i] = initial;
      return [states[i], (v) => { states[i] = typeof v === "function" ? v(states[i]) : v; }];
    },
    useRef(initial) {
      const i = cursor++;
      return (states[i] ??= { current: initial });
    },
    useEffect(run, deps) {
      const i = cursor++;
      if (!states[i] || deps.some((d, j) => d !== states[i][j])) {
        states[i] = deps;
        effects.push(run);
      }
    },
  };
  runInNewContext(readFileSync(new URL("../../lib/client.js", import.meta.url), "utf8"), {
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout(id) { timers[id - 1] = null; },
    window: {
      __ModuleLoader__: {
        load(entry) {
          plugin = entry.factory(() => react);
        },
      },
    },
  });
  const nodes = (tree) => [
    tree,
    ...(Array.isArray(tree?.children) ? tree.children.filter((x) => typeof x === "object").flatMap(nodes) : []),
  ];
  const render = () => {
    cursor = 0;
    return plugin.AgentRelayPanel({ rpc, openSession() {} });
  };
  const flush = async () => {
    for (const run of effects.splice(0)) run();
    await new Promise((r) => setImmediate(r));
  };
  return { nodes, render, flush, tick: async () => { timers.shift()(); await flush(); } };
}

test("前置安装抽屉：豆包页签支持 web / cli 二选一互斥切换、扫码登录引导与技能安装", async () => {
  const calls = [];
  let doubaoMode = "web";
  let progress = { stage: "idle", message: "", elapsed: 0 };
  let cliModel = null;
  let cliPermission = "ask_always";
  let cliStatus = {
    installed: false,
    version: null,
    command: null,
    state: "not_installed",
    user_id: null,
    device_id: null,
    message: "未检测到本地 doubao CLI；请先安装：npm i -g @bytedance/doubao-cli",
    install_command: "npm i -g @bytedance/doubao-cli",
    login_command: "doubao login",
    skills_dir: "/Users/demo/.agents/skills",
  };
  const catalog = [
    { name: "claude-notify", label: "向 Claude 发送消息", target_agent: "claude", available: true, reason: null },
    { name: "doubao-notify", label: "向豆包发送消息", target_agent: "doubao", available: true, reason: null },
  ];

  const makeOverview = () => ({
    plugin_version: "0.4.3",
    previous_version: null,
    upgraded: false,
    dismissed: false,
    first_time: false,
    auto_synced_count: 0,
    needs_attention: false,
    show_banner: false,
    checked_at: Date.now(),
    agents: [
      { agent: "claude", configured: true, detected: true, overall: "ok", version: "2.1.0", installed_optional_skills: [], outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
    ],
    doubao: {
      mode: doubaoMode,
      cli_model: cliModel,
      cli_permission_mode: cliPermission,
      configured: doubaoMode === "cli" ? cliStatus.installed && cliStatus.state === "connected" : false,
      auth: { state: doubaoMode === "cli" ? (cliStatus.state === "connected" ? "connected" : "signed_out") : "signed_out", message: "尚未登录豆包" },
      ...(doubaoMode === "cli" ? { cli: cliStatus } : {}),
      installed_on: [],
    },
    detected_agents: {
      claude: { installed: true, reason: "Claude 2.1.0" },
      doubao: { installed: false, reason: "未就绪" },
    },
  });

  const rpc = {
    async call(_channel, method, args) {
      const endpoint = method.split("/").at(-1);
      calls.push({ endpoint, args });
      if (endpoint === "list") return { ok: true, value: { items: [] } };
      if (endpoint === "agents") return { ok: true, value: [] };
      if (endpoint === "setup_overview") return { ok: true, value: makeOverview() };
      if (endpoint === "team_doubao") return { ok: true, value: { state: "signed_out", message: "尚未登录豆包" } };
      if (endpoint === "setup_doubao_mode") {
        if (args.mode) doubaoMode = args.mode;
        if (args.cli_model !== undefined) cliModel = args.cli_model;
        if (args.cli_permission_mode) cliPermission = args.cli_permission_mode;
        return {
          ok: true,
          value: {
            mode: doubaoMode,
            cli_model: cliModel,
            cli_permission_mode: cliPermission,
            updated_at: Date.now(),
          },
        };
      }
      if (endpoint === "setup_doubao_cli_install_status") return { ok: true, value: progress };
      if (endpoint === "setup_doubao_cli_install") {
        progress = { stage: "installing", downloadPercent: 42, elapsed: 6, message: "" };
        return { ok: true, value: progress };
      }
      if (endpoint === "setup_doubao_cli_login") {
        return { ok: true, value: { launched: true, command: "doubao login", message: "已在系统终端启动 doubao login" } };
      }
      if (endpoint === "setup_check") {
        return {
          ok: true,
          value: {
            agent: args.agent,
            overall: !cliStatus.installed ? "unavailable" : cliStatus.state === "connected" ? "ok" : "needs_action",
            version: cliStatus.version,
            items: [
              { key: "doubao_cli", status: cliStatus.installed ? "ok" : "unavailable", message: cliStatus.message },
              { key: "doubao_cli_auth", status: cliStatus.state === "connected" ? "ok" : "missing", message: cliStatus.message },
            ],
            doubao_cli: cliStatus,
            optional_skills: catalog,
            installed_optional_skills: [],
            next_steps: [],
          },
        };
      }
      if (endpoint === "setup_install") {
        return {
          ok: true,
          value: {
            agent: args.agent,
            overall: "changed",
            version: cliStatus.version,
            items: [{ key: "skill", status: "ok", action: "installed", message: "已安装" }],
            doubao_cli: cliStatus,
            optional_skills: catalog,
            installed_optional_skills: args.optional_skills ?? [],
            next_steps: [],
          },
        };
      }
      return { ok: true, value: {} };
    },
  };

  const ui = clientHarness(rpc);
  let tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "panel-tab" && n.props["data-tab"] === "setup").props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();

  // 切换到豆包页签：默认 web 模式，展示模式开关和网页登录卡片，不展示 CLI 卡片。
  ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "setup-agent-tab" && n.props["data-agent"] === "doubao").props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "doubao-mode-switch"));
  const modeText = mode => ui.nodes(ui.nodes(tree).find(n => n.props["data-doubao-mode"] === mode))
    .flatMap(n => n.children.filter(c => typeof c === "string")).join(" ");
  assert.match(modeText("web"), /免安装.*连接稳定性可能有所波动/);
  assert.match(modeText("cli"), /推荐.*豆包官方 CLI.*多 Agent 接力/);
  assert.ok(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "doubao-auth-guide"));
  assert.equal(ui.nodes(tree).some((n) => n.props?.["data-dsh-part"] === "doubao-cli-status"), false);
  assert.equal(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "doubao-distribution"), undefined);
  const webText = ui.nodes(tree).flatMap((n) => n.children.filter((c) => typeof c === "string")).join(" ");
  assert.equal(webText.includes("其他 Agent → 豆包"), false);
  assert.match(webText, /在其他 Agent 页签勾选 doubao-notify 即可调用豆包/);

  // 点击切换到本地 CLI 模式（未安装态）
  ui.nodes(tree).find((n) => n.props?.["data-doubao-mode"] === "cli").props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_doubao_mode" && c.args?.mode === "cli"));
  assert.ok(calls.some((c) => c.endpoint === "setup_check" && c.args?.agent === "doubao"));
  assert.equal(ui.nodes(tree).some((n) => n.props?.["data-dsh-part"] === "doubao-auth-guide"), false, "CLI 模式下不得展示网页登录卡片");
  await ui.flush(); tree = ui.render();
  const statusCard = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "doubao-cli-status");
  assert.ok(statusCard);
  const statusText = ui.nodes(statusCard).flatMap((n) => n.children.filter((c) => typeof c === "string")).join(" ");
  assert.match(statusText, /npm i -g @bytedance\/doubao-cli/);

  const button = (label) => ui.nodes(tree).find(n => n.type === "button" && n.children.includes(label));
  assert.ok(ui.nodes(tree).some(n => n.children.includes("推荐")));
  assert.equal(calls.some(c => c.endpoint === "setup_doubao_cli_install"), false);
  assert.equal(button("下载安装 CLI").props.disabled, false);
  button("下载安装 CLI").props.onClick();
  await ui.flush(); tree = ui.render();
  assert.equal(ui.nodes(tree).find(n => n.type === "progress").props.value, 42);
  assert.equal(button("重新检测").props.disabled, true);
  assert.equal(button("安装 / 修复技能").props.disabled, true);
  assert.equal(ui.nodes(tree).find(n => n.props["data-doubao-mode"] === "web").props.disabled, true);
  progress = { stage: "failed", elapsed: 0, message: "下载失败，请检查网络" };
  await ui.tick(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(ui.nodes(tree).some(n => n.props.role === "alert" && n.children.includes(progress.message)));
  assert.ok(button("复制安装命令"));
  assert.equal(button("重试安装").props.disabled, false);
  button("重试安装").props.onClick();
  await ui.flush(); tree = ui.render();
  progress = { stage: "verifying", elapsed: 7, message: "" };
  await ui.tick(); tree = ui.render();
  assert.equal(ui.nodes(tree).find(n => n.type === "progress").props.value, undefined);
  assert.equal(calls.filter(c => c.endpoint === "setup_doubao_cli_install").length, 2);
  assert.equal(calls.some(c => c.endpoint === "setup_install" || c.endpoint === "setup_doubao_cli_login"), false);

  // 完成后自动检测版本和登录状态，无需手动点击。
  cliStatus = {
    ...cliStatus,
    installed: true,
    version: "2.42.1",
    command: "/opt/homebrew/bin/doubao",
    state: "signed_out",
    message: "首次安装豆包 CLI 后需要完成扫码登录（与网页版登录态独立），请在终端运行 doubao login",
  };
  progress = { stage: "done", elapsed: 0, message: "" };
  await ui.tick(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.equal(button("下载安装 CLI"), undefined);
  assert.ok(ui.nodes(tree).some(n => n.children.includes("已安装 v2.42.1")));
  const authCard = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "doubao-cli-auth");
  const authText = ui.nodes(authCard).flatMap((n) => n.children.filter((c) => typeof c === "string")).join(" ");
  assert.match(authText, /豆包 App 扫描终端中的二维码/);
  assert.match(authText, /doubao login/);

  const launchBtn = ui.nodes(authCard).find((n) => n.type === "button" && n.children.includes("在终端打开扫码登录"));
  assert.ok(launchBtn);
  launchBtn.props.onClick();
  await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_doubao_cli_login"));

  // 模拟扫码登录完成 -> 展示用户 ID、设备 ID，并可安装技能
  cliStatus = {
    ...cliStatus,
    state: "connected",
    user_id: "2390787058045556",
    device_id: "1668383531864904",
    message: "豆包 CLI 已扫码登录（用户 ID：2390787058045556）",
  };
  ui.nodes(tree).find((n) => n.type === "button" && n.children.includes("重新检测")).props.onClick();
  await ui.flush(); tree = ui.render();
  const connectedText = ui.nodes(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "doubao-cli-auth"))
    .flatMap((n) => n.children.filter((c) => typeof c === "string")).join(" ");
  assert.match(connectedText, /2390787058045556/);
  assert.match(connectedText, /1668383531864904/);

  const installBtn = ui.nodes(tree).find((n) => n.type === "button" && n.children.includes("安装 / 修复技能"));
  assert.ok(installBtn);
  assert.equal(installBtn.props.disabled, false);
  assert.equal(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "doubao-distribution"), undefined);
  installBtn.props.onClick();
  await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_install" && c.args?.agent === "doubao"));
});

test("豆包页签（网页与 CLI 模式）统一不渲染「其他 Agent → 豆包」分发区块，CLI 技能安装保持 0ms 状态更新", async () => {
  const installedDoubaoSkills = [];
  let overviewCalls = 0;
  let resolveSlowOverview;
  let resolveDoubaoInstall;
  const cliStatus = {
    installed: true,
    version: "2.42.1",
    command: "/opt/homebrew/bin/doubao",
    state: "connected",
    user_id: "2390787058045556",
    device_id: "1668383531864904",
    message: "豆包 CLI 已登录",
    install_command: "npm i -g @bytedance/doubao-cli",
    login_command: "doubao login",
    skills_dir: "/Users/demo/.agents/skills",
  };
  const catalog = [
    { name: "claude-notify", label: "向 Claude 发送消息", target_agent: "claude", available: true, reason: null },
    { name: "workbuddy-notify", label: "向 WorkBuddy 发送消息", target_agent: "workbuddy", available: true, reason: null },
    { name: "doubao-notify", label: "向豆包发送消息", target_agent: "doubao", available: true, reason: null },
  ];

  const makeOverview = () => ({
    plugin_version: "0.4.4",
    previous_version: null,
    upgraded: false,
    dismissed: false,
    first_time: false,
    auto_synced_count: 0,
    needs_attention: false,
    show_banner: false,
    checked_at: Date.now(),
    agents: [
      { agent: "claude", configured: true, detected: true, overall: "ok", version: "2.1.0", installed_optional_skills: [], outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
    ],
    doubao: {
      mode: "cli",
      cli_model: null,
      cli_permission_mode: "ask_always",
      configured: true,
      auth: { state: "connected", message: "豆包 CLI 已连接" },
      cli: cliStatus,
      installed_on: [],
    },
    workbuddy: {
      mode: "remote-channel",
      channel: "feishu",
      configured: true,
      state: "authorized",
      message: "已就绪",
      online: true,
      installed_on: [],
      skills_dir: "/Users/demo/.workbuddy/skills",
      core_skills_installed: true,
      installed_skills: [],
    },
    detected_agents: {
      claude: { installed: true, reason: "Claude 2.1.0" },
      workbuddy: { installed: true, reason: "WorkBuddy 已就绪" },
      doubao: { installed: true, reason: "豆包 CLI 已连接" },
    },
  });

  const rpc = {
    async call(_channel, method, args) {
      const endpoint = method.split("/").at(-1);
      if (endpoint === "list") return { ok: true, value: { items: [] } };
      if (endpoint === "agents") return { ok: true, value: [] };
      if (endpoint === "setup_doubao_cli_install_status") return { ok: true, value: { stage: "idle", message: "", elapsed: 0 } };
      if (endpoint === "setup_overview") {
        overviewCalls += 1;
        if (overviewCalls === 1) return { ok: true, value: makeOverview() };
        return await new Promise((resolve) => {
          resolveSlowOverview = () => resolve({ ok: true, value: makeOverview() });
        });
      }
      if (endpoint === "setup_check" && args.agent === "doubao") {
        return {
          ok: true,
          value: {
            agent: "doubao",
            overall: "needs_action",
            version: cliStatus.version,
            items: [
              { key: "doubao_cli", status: "ok", message: cliStatus.message },
              { key: "doubao_cli_auth", status: "ok", message: cliStatus.message },
              { key: "skill", status: "missing", message: "未安装" },
            ],
            doubao_cli: cliStatus,
            optional_skills: catalog,
            installed_optional_skills: [...installedDoubaoSkills],
            next_steps: [],
          },
        };
      }
      if (endpoint === "setup_install" && args.agent === "doubao") {
        return await new Promise((resolve) => {
          resolveDoubaoInstall = () => {
            installedDoubaoSkills.splice(0, installedDoubaoSkills.length, ...(args.optional_skills ?? []));
            resolve({
              ok: true,
              value: {
                agent: "doubao",
                overall: "changed",
                version: cliStatus.version,
                items: [{ key: "skill", status: "ok", action: "installed", message: "已安装" }],
                doubao_cli: cliStatus,
                optional_skills: catalog,
                installed_optional_skills: [...installedDoubaoSkills],
                next_steps: [],
              },
            });
          };
        });
      }
      return { ok: true, value: {} };
    },
  };

  const ui = clientHarness(rpc);
  const textOf = (root) => ui.nodes(root).flatMap((n) => n.children.filter((c) => typeof c === "string")).join(" ");

  let tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "panel-tab" && n.props["data-tab"] === "setup").props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "setup-agent-tab" && n.props["data-agent"] === "doubao").props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();

  assert.equal(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "doubao-distribution"), undefined);
  assert.equal(textOf(tree).includes("其他 Agent → 豆包"), false);
  const skillGrid = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "setup-skill-grid");
  assert.ok(skillGrid);

  const installBtn = ui.nodes(tree).find((n) => n.type === "button" && n.children.includes("安装 / 修复技能"));
  assert.ok(installBtn);
  installBtn.props.onClick();
  tree = ui.render();
  resolveDoubaoInstall();
  await ui.flush(); tree = ui.render();

  const skillGridAfter = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "setup-skill-grid");
  assert.match(textOf(skillGridAfter), /已安装/, "setup_overview 挂起未返回前，豆包 CLI 技能卡片应已 0ms 切换为「已安装」");

  resolveSlowOverview?.();
  await ui.flush(); tree = ui.render();
  assert.equal(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "doubao-distribution"), undefined);
});
