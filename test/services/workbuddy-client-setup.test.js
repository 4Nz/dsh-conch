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
    setInterval(fn) { timers.push(fn); return timers.length; },
    clearInterval(id) { timers[id - 1] = null; },
    window: {
      confirm: () => true,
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
  return { nodes, render, flush };
}

test("Conch 海螺 → 配置 → WorkBuddy 双模式：默认零手填远程通道 + 连通测试 + 切换开放平台 API 凭据与 OAuth 授权", async () => {
  const calls = [];
  let wbState = {
    mode: "remote-channel",
    state: "authorized",
    message: "已自动接通飞书远程通道（助理：藿藿 · 单聊就绪）",
    config: {
      configured: false,
      client_id: "",
      has_client_secret: false,
      redirect_uri: "http://127.0.0.1:18765/workbuddy/callback",
      api_base_url: "https://open.workbuddy.cn",
    },
    scope: null,
    open_id: null,
    expires_at: null,
    has_refresh_token: false,
    online: true,
    authorize_url: null,
    callback_listening: false,
    checked_at: Date.now(),
    remote: {
      channel: "feishu",
      channel_label: "飞书",
      ready: true,
      state: "ready",
      message: "已自动接通飞书远程通道（助理：藿藿 · 单聊就绪）",
      workbuddy_channel: {
        found: true,
        enabled: true,
        connection_mode: "webhook",
        app_id: "cli_a944dd677eb89cca",
      },
      cli_tool: {
        name: "lark-cli",
        installed: true,
        command: "/opt/homebrew/bin/lark-cli",
        logged_in: true,
        token_status: "valid",
        app_id: "cli_a944dd677eb89cca",
        user_name: "JoDva",
        login_command: "lark-cli auth login",
      },
      target: {
        bot_name: "藿藿",
        bot_open_id: "ou_bot_1",
        chat_id: "oc_dm_feishu_ui",
      },
      checked_at: Date.now(),
    },
    last_test: null,
  };
  const installedSkills = { claude: [], codex: ["workbuddy-notify"], agy: [], hermes: [], grok: [] };
  let wbCoreInstalled = false;
  let wbInstalledSkills = [];

  const makeOverview = () => ({
    plugin_version: "0.4.4",
    previous_version: null,
    upgraded: false,
    dismissed: false,
    first_time: false,
    auto_synced_count: 0,
    needs_attention: wbState.state === "expired",
    show_banner: false,
    checked_at: Date.now(),
    agents: [
      { agent: "claude", configured: true, detected: true, overall: "ok", version: "2.1.0", installed_optional_skills: installedSkills.claude, outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
      { agent: "codex", configured: true, detected: true, overall: "ok", version: "0.99.0", installed_optional_skills: installedSkills.codex, outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
      { agent: "agy", configured: true, detected: true, overall: "ok", version: "1.0.0", installed_optional_skills: installedSkills.agy, outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
      { agent: "hermes", configured: true, detected: true, overall: "ok", version: "0.4.0", installed_optional_skills: installedSkills.hermes, outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
      { agent: "grok", configured: true, detected: true, overall: "ok", version: "0.3.0", installed_optional_skills: installedSkills.grok, outdated: [], missing: [], conflict: [], updated_items: [], next_steps: [] },
    ],
    workbuddy: {
      mode: wbState.mode,
      channel: wbState.mode === "remote-channel" ? "feishu" : null,
      configured: wbState.state === "authorized",
      state: wbState.state,
      message: wbState.message,
      online: wbState.online,
      installed_on: Object.entries(installedSkills).filter(([, s]) => s.includes("workbuddy-notify")).map(([a]) => a),
      skills_dir: "/Users/demo/.workbuddy/skills",
      core_skills_installed: wbCoreInstalled,
      installed_skills: wbInstalledSkills,
    },
    detected_agents: {
      claude: { installed: true, reason: "Claude 2.1.0" },
      codex: { installed: true, reason: "Codex 0.99.0" },
      agy: { installed: true, reason: "Antigravity 1.0.0" },
      hermes: { installed: true, reason: "Hermes 0.4.0" },
      grok: { installed: true, reason: "Grok 0.3.0" },
      workbuddy: { installed: wbState.state === "authorized", reason: wbState.message },
    },
  });

  const rpc = {
    async call(_channel, method, args) {
      const endpoint = method.split("/").at(-1);
      calls.push({ endpoint, args });
      if (endpoint === "list") return { ok: true, value: { items: [] } };
      if (endpoint === "agents") return { ok: true, value: [] };
      if (endpoint === "setup_overview") return { ok: true, value: makeOverview() };
      if (endpoint === "relay_records") {
        return {
          ok: true,
          value: {
            items: [
              {
                id: "rel-wb-1",
                kind: "message",
                request_id: "req-wb-1",
                source_agent: "codex",
                target_agent: "workbuddy",
                source_session_id: "11111111-1111-4111-8111-111111111111",
                target_session_id: "local-assistant",
                summary: "请检查 WorkBuddy 助理状态",
                status: "sent",
                delivery_status: "sent",
                created_at: Date.now(),
                updated_at: Date.now(),
              },
            ],
            counts: { all: 1, running: 0, sent: 1, done: 0, warn: 0 },
            following_cursors: [],
          },
        };
      }
      if (endpoint === "agent_aliases") {
        return {
          ok: true,
          value: {
            format: 1,
            file: "/Users/demo/.dsh/agent-relay/agent-aliases.json",
            summary: "",
            conflicts: [],
            agents: {
              dsh: { display_name: "大肥鱼", aliases: [] },
              agy: { display_name: "哈基米", aliases: [] },
              claude: { display_name: "克总", aliases: [] },
              codex: { display_name: "Codex", aliases: [] },
              hermes: { display_name: "爱马仕", aliases: [] },
              grok: { display_name: "格罗克", aliases: [] },
              doubao: { display_name: "豆包", aliases: [] },
              workbuddy: { display_name: "WorkBuddy", aliases: ["工作伙伴"] },
            },
          },
        };
      }
      if (endpoint === "cleanup_settings") {
        return {
          ok: true,
          value: { format: 1, file: null, auto_cleanup: true, relay_retention_days: 30, subscription_retention_days: 30 },
        };
      }
      if (endpoint === "setup_workbuddy") {
        if (args.action === "status") return { ok: true, value: wbState };
        if (args.action === "discover") {
          return { ok: true, value: wbState };
        }
        if (args.action === "test_connection") {
          wbState = {
            ...wbState,
            last_test: {
              ok: true,
              mode: "remote-channel",
              channel: "feishu",
              duration_ms: 1200,
              reply_preview: "WB_OK_123456",
              message: "飞书远程通道连通正常（耗时 1.2 秒）",
              checked_at: Date.now(),
            },
          };
          return { ok: true, value: wbState };
        }
        if (args.action === "set_mode") {
          wbState = {
            ...wbState,
            mode: args.mode,
            state: args.mode === "openapi" ? (wbState.config.configured ? "unauthorized" : "unconfigured") : "authorized",
            message: args.mode === "openapi" ? "尚未配置 WorkBuddy 开放平台应用凭据" : wbState.remote.message,
          };
          return { ok: true, value: wbState };
        }
        if (args.action === "save_config") {
          wbState = {
            ...wbState,
            state: "unauthorized",
            message: "已保存开放平台应用凭据，尚未完成 OAuth 2.1 用户授权",
            config: {
              configured: true,
              client_id: args.client_id,
              has_client_secret: true,
              redirect_uri: args.redirect_uri,
              api_base_url: args.api_base_url || "https://open.workbuddy.cn",
            },
          };
          return { ok: true, value: wbState };
        }
        if (args.action === "auth_start") {
          wbState = {
            ...wbState,
            state: "authorizing",
            message: "等待在浏览器完成 WorkBuddy OAuth 2.1 授权",
            authorize_url: "https://open.workbuddy.cn/openapi/v2/authorize?client_id=wb_ui_app&state=st_123",
            callback_listening: true,
          };
          return { ok: true, value: wbState };
        }
        if (args.action === "auth_complete") {
          wbState = {
            ...wbState,
            state: "authorized",
            message: "已完成 OAuth 2.1 授权",
            open_id: "wb_uid_777",
            scope: "user.localassistant.readable user.localassistant.invokable",
            has_refresh_token: true,
            authorize_url: null,
            callback_listening: false,
          };
          return { ok: true, value: wbState };
        }
        if (args.action === "check") {
          wbState = {
            ...wbState,
            state: "authorized",
            online: true,
            message: "WorkBuddy 开放平台授权有效，PC 本地助理在线",
          };
          return { ok: true, value: wbState };
        }
        if (args.action === "disconnect") {
          wbState = {
            ...wbState,
            state: "unauthorized",
            online: null,
            open_id: null,
            scope: null,
            has_refresh_token: false,
            message: "已保存开放平台应用凭据，尚未完成 OAuth 2.1 用户授权",
          };
          return { ok: true, value: wbState };
        }
      }
      if (endpoint === "setup_install") {
        if (args.agent === "workbuddy") {
          wbCoreInstalled = true;
          wbInstalledSkills = [...new Set(args.optional_skills ?? [])];
          return {
            ok: true,
            value: {
              agent: "workbuddy",
              overall: "changed",
              version: null,
              workbuddy_skills_dir: "/Users/demo/.workbuddy/skills",
              items: [
                { key: "skill", status: "ok", action: "installed", message: "dsh-notify 已安装" },
                ...wbInstalledSkills.map((k) => ({ key: k, status: "ok", action: "installed", message: `${k} 已安装` })),
              ],
              installed_optional_skills: wbInstalledSkills,
              next_steps: [],
            },
          };
        }
        installedSkills[args.agent] = args.optional_skills ?? [];
        return {
          ok: true,
          value: {
            agent: args.agent,
            overall: "changed",
            version: "2.1.0",
            items: [{ key: "workbuddy-notify", status: "ok", action: "installed", message: "已安装" }],
            installed_optional_skills: installedSkills[args.agent],
            next_steps: [],
          },
        };
      }
      return { ok: true, value: {} };
    },
  };

  const assertOfficialWorkBuddyLogo = (root, label) => {
    const marks = ui.nodes(root).filter((n) => n.props?.["data-agent-logo"] === "workbuddy");
    assert.ok(marks.length > 0, `${label} 应渲染 WorkBuddy 官方 Logo`);
    for (const mark of marks) {
      const graphic = mark.children[0];
      assert.equal(graphic.type, "img", `${label} WorkBuddy Logo 应为官方 SVG 图片`);
      assert.ok(
        graphic.props.src.startsWith("data:image/svg+xml,"),
        `${label} WorkBuddy Logo 应使用内联 SVG data URI`,
      );
      assert.ok(
        decodeURIComponent(graphic.props.src).includes("#0EC7A8"),
        `${label} WorkBuddy Logo 应包含官方青绿渐变配色`,
      );
    }
  };

  const ui = clientHarness(rpc);
  let tree = ui.render(); await ui.flush(); tree = ui.render();
  ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "panel-tab" && n.props["data-tab"] === "setup").props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();

  // 校验左侧导航栏与昵称维护页均渲染官方 WorkBuddy Logo
  const navRail = ui.nodes(tree).find((n) => n.type === "aside");
  assertOfficialWorkBuddyLogo(navRail, "配置左侧导航栏");
  const aliasList = ui.nodes(tree).find((n) => n.props?.className === "alias-editor-list");
  assertOfficialWorkBuddyLogo(aliasList, "昵称与维护页");

  // 切到 WorkBuddy 页签
  const wbTab = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "setup-agent-tab" && n.props["data-agent"] === "workbuddy");
  assert.ok(wbTab);
  wbTab.props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();

  const buttonByText = (text) => ui.nodes(tree).find((n) => n.type === "button" && n.children.includes(text));
  const inputByLabel = (label) => ui.nodes(tree).find((n) => n.type === "input" && n.props?.["aria-label"] === label);
  const textOf = (root) => ui.nodes(root).flatMap((n) => n.children.filter((c) => typeof c === "string")).join(" ");

  // 1) 默认处于「复用已打通的远程通道」：零手填表单，显示官方 Logo、自动检测状态与「重新检测」「连通测试」按钮。
  const modeCard = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-mode-switch");
  assert.ok(modeCard);
  assertOfficialWorkBuddyLogo(modeCard, "WorkBuddy 配置页标题");
  assert.ok(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-remote-status"));
  assert.equal(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-config-form"), undefined);
  assert.equal(ui.nodes(tree).filter((n) => n.type === "input").length, 0);
  assert.ok(buttonByText("重新检测"));
  assert.ok(buttonByText("连通测试"));

  // 1a) 校验双向联动列表包含全部本地 Agent（含 Grok）与豆包，且半边已装（Codex 有 workbuddy-notify、WorkBuddy 缺 codex-notify）不会误报已安装！
  const distSection = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-distribution");
  assert.ok(distSection);
  const distRows = ui.nodes(distSection).filter((n) => n.props?.["data-dsh-part"] === "workbuddy-dist-row");
  assert.deepEqual(
    distRows.map((r) => r.props["data-target-agent"]),
    ["claude", "codex", "agy", "hermes", "grok", "doubao"],
  );
  const codexRowBefore = distRows.find((r) => r.props["data-target-agent"] === "codex");
  assert.match(textOf(codexRowBefore), /WorkBuddy 侧缺 codex-notify/);
  const codexFixBtn = ui.nodes(codexRowBefore).find((n) => n.props?.["data-dsh-part"] === "workbuddy-dist-btn");
  assert.equal(codexFixBtn.children[0], "补齐双向");

  // 点击 Codex「补齐双向」：同时安装 Codex 侧 workbuddy-notify 与 WorkBuddy 侧 codex-notify + dsh-notify
  codexFixBtn.props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_install" && c.args?.agent === "codex" && c.args?.optional_skills?.includes("workbuddy-notify")));
  assert.ok(calls.some((c) => c.endpoint === "setup_install" && c.args?.agent === "workbuddy" && c.args?.optional_skills?.includes("codex-notify")));
  const codexRowAfter = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-dist-row" && n.props["data-target-agent"] === "codex");
  assert.match(textOf(codexRowAfter), /已双向打通/);
  const wbLocalBar = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-local-skills");
  assert.match(textOf(wbLocalBar), /\/Users\/demo\/\.workbuddy\/skills/);
  assert.match(textOf(wbLocalBar), /dsh-notify 已安装/);
  assert.match(textOf(wbLocalBar), /codex-notify/);

  // 点击 Grok「双向补装」：双向安装同时保留 WorkBuddy 侧已装的 codex-notify
  const grokBtn = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-dist-btn" && n.props["data-target-agent"] === "grok");
  assert.ok(grokBtn);
  grokBtn.props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_install" && c.args?.agent === "grok" && c.args?.optional_skills?.includes("workbuddy-notify")));
  const wbGrokInstall = calls.filter((c) => c.endpoint === "setup_install" && c.args?.agent === "workbuddy").at(-1);
  assert.ok(wbGrokInstall.args.optional_skills.includes("codex-notify"));
  assert.ok(wbGrokInstall.args.optional_skills.includes("grok-notify"));

  buttonByText("重新检测").props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_workbuddy" && c.args?.action === "discover"));

  buttonByText("连通测试").props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_workbuddy" && c.args?.action === "test_connection"));
  assert.ok(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-last-test"));

  // 2) 切换到「手动输入配置（开放平台 API）」模式，测试凭据保存、OAuth 授权、检测与断开。
  const openApiOption = ui.nodes(tree).find(
    (n) => n.props?.["data-dsh-part"] === "workbuddy-mode-option" && n.props?.["data-workbuddy-mode"] === "openapi",
  );
  assert.ok(openApiOption);
  openApiOption.props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_workbuddy" && c.args?.action === "set_mode" && c.args?.mode === "openapi"));

  assert.ok(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-config-form"));
  assert.ok(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-auth-card"));
  assert.ok(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-distribution"));

  inputByLabel("WorkBuddy Client ID").props.onChange({ target: { value: "wb_ui_app" } });
  inputByLabel("WorkBuddy Client Secret").props.onChange({ target: { value: "sk_ui_never_echo" } });
  tree = ui.render();
  buttonByText("保存凭据").props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();

  assert.ok(calls.some((c) => c.endpoint === "setup_workbuddy" && c.args?.action === "save_config" && c.args?.client_id === "wb_ui_app"));
  assert.equal(inputByLabel("WorkBuddy Client Secret").props.value, "");
  assert.equal(JSON.stringify(tree).includes("sk_ui_never_echo"), false);

  buttonByText("发起 OAuth 授权").props.onClick();
  await ui.flush(); tree = ui.render();
  assert.ok(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-authorize-url"));
  assert.ok(ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-manual-callback"));

  inputByLabel("WorkBuddy 回调 URL 或授权码").props.onChange({
    target: { value: "http://127.0.0.1:18765/workbuddy/callback?code=c_1&state=st_123" },
  });
  tree = ui.render();
  buttonByText("手动完成授权回调").props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_workbuddy" && c.args?.action === "auth_complete"));

  buttonByText("检测连通性").props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_workbuddy" && c.args?.action === "check"));

  // 分发双向技能到 Claude Code
  const claudeDistBtn = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "workbuddy-dist-btn" && n.props["data-target-agent"] === "claude");
  assert.ok(claudeDistBtn);
  claudeDistBtn.props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_install" && c.args?.agent === "claude" && c.args?.optional_skills?.includes("workbuddy-notify")));
  assert.ok(calls.some((c) => c.endpoint === "setup_install" && c.args?.agent === "workbuddy" && c.args?.optional_skills?.includes("claude-notify")));

  buttonByText("断开授权").props.onClick();
  await ui.flush(); tree = ui.render(); await ui.flush(); tree = ui.render();
  assert.ok(calls.some((c) => c.endpoint === "setup_workbuddy" && c.args?.action === "disconnect"));

  // 3) 切换到「接力」页签，验证接力历史列表渲染 WorkBuddy 官方 Logo
  ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "panel-tab" && n.props["data-tab"] === "relay").props.onClick();
  tree = ui.render(); await ui.flush(); tree = ui.render();
  const relayRow = ui.nodes(tree).find((n) => n.props?.["data-dsh-part"] === "relay-row");
  assert.ok(relayRow);
  assertOfficialWorkBuddyLogo(relayRow, "接力历史列表");
});
