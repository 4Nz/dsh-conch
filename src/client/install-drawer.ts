import { createElement as h } from "react";
import { AGY_AUTOMATIONS_GUIDE_IMAGE } from "./agy-automations-image.js";
import { Drawer, fieldSelect } from "./drawer.js";
import { SETUP_ITEM, SETUP_LABEL, SETUP_OVERALL } from "./format.js";

const DOUBAO_AUTH_LABEL: Record<string, string> = {
  signed_out: "未登录",
  logging_in: "等待登录",
  saved: "登录态已保存",
  connected: "已连接",
  expired: "登录已失效",
  unavailable: "暂不可用",
};

export interface InstallDrawerContext {
  busy: boolean;
  installAgent: string;
  notifyCatalog: any[];
  optionalSkills: string[];
  installBusy: boolean;
  enableAgySandbox: boolean;
  onToggleSandbox: (enabled: boolean) => void;
  setupReport: any;
  probe: any;
  doubaoAuth?: { state: string; message: string } | null;
  doubaoBusy?: boolean;
  doubaoError?: string;
  onDoubaoAction?: (action: "login" | "check" | "cancel" | "logout") => void;
  installError: string;
  setupMessage: string;
  onClose: () => void;
  onChangeAgent: (agent: string) => void;
  onToggleOptionalSkill: (name: string, checked: boolean) => void;
  onRunSetup: (endpoint: "setup_check" | "setup_install" | "setup_uninstall") => void;
  onStartProbe: () => void;
}

export function renderInstallDrawer(ctx: InstallDrawerContext) {
  const {
    busy,
    installAgent,
    notifyCatalog,
    optionalSkills,
    installBusy,
    enableAgySandbox,
    onToggleSandbox,
    setupReport,
    probe,
    doubaoAuth,
    doubaoBusy = false,
    doubaoError = "",
    onDoubaoAction,
    installError,
    setupMessage,
    onClose,
    onChangeAgent,
    onToggleOptionalSkill,
    onRunSetup,
    onStartProbe,
  } = ctx;

  return h(
    Drawer,
    { title: "前置安装接入", onClose },
    fieldSelect(
      "Agent",
      installAgent,
      onChangeAgent,
      [
        ["claude", "Claude"],
        ["codex", "Codex"],
        ["agy", "Antigravity"],
        ["hermes", "Hermes"],
      ],
    ),
    h(
      "fieldset",
      { disabled: installBusy },
      h("legend", null, "可选接力 Skill"),
      ...notifyCatalog.map(({ name, label, available, reason }) =>
        h(
          "label",
          { key: name, style: { display: "block" } },
          h("input", {
            type: "checkbox",
            disabled: !available,
            checked: optionalSkills.includes(name),
            onChange: (e: any) => onToggleOptionalSkill(name, e.target.checked),
          }),
          " ",
          `${name}：${label}${available ? "" : `（${reason}）`}`,
        ),
      ),
    ),
    setupReport?.agy_sandbox && h("div", null,
      h("label", { style: { display: "block" } },
        h("input", { type: "checkbox", checked: setupReport.agy_sandbox.status === "ok" || enableAgySandbox,
          disabled: installBusy || setupReport.agy_sandbox.status !== "missing",
          onChange: (e: any) => onToggleSandbox(e.target.checked) }), " 允许 agy CLI 在沙箱内自动执行终端命令"),
      h("p", { className: "muted small" }, "建议在需要主动创建 agy 后台会话时启用。此设置影响当前用户的所有 agy CLI 会话。"),
      setupReport.agy_sandbox.status !== "missing" && h("p", null, setupReport.agy_sandbox.message)),
    (() => {
      const auth = doubaoAuth ?? setupReport?.doubao_auth ?? null;
      if (!auth || !optionalSkills.includes("doubao-notify")) return null;
      const state = auth.state;
      return h(
        "div",
        { className: "notice small setup-guide", "data-dsh-part": "doubao-auth-guide" },
        h(
          "strong",
          null,
          `豆包登录态：${DOUBAO_AUTH_LABEL[state] ?? state}`,
        ),
        h("p", { className: "muted small" }, auth.message),
        h(
          "p",
          { className: "muted small" },
          "打开独立 Chrome 或 Edge 窗口完成扫码/短信登录后自动保存至本机私有文件，与 TeamRelay 共用登录态，无需启用 TeamRelay。",
        ),
        onDoubaoAction &&
          h(
            "div",
            { className: "row" },
            state === "logging_in"
              ? h(
                  "button",
                  {
                    type: "button",
                    disabled: installBusy || doubaoBusy,
                    onClick: () => onDoubaoAction("cancel"),
                  },
                  "取消登录",
                )
              : h(
                  "button",
                  {
                    type: "button",
                    className: ["signed_out", "expired", "unavailable"].includes(state)
                      ? "primary"
                      : undefined,
                    disabled: installBusy || doubaoBusy,
                    onClick: () => onDoubaoAction("login"),
                  },
                  ["saved", "connected", "expired"].includes(state)
                    ? "重新登录豆包"
                    : "登录豆包",
                ),
            h(
              "button",
              {
                type: "button",
                disabled:
                  installBusy ||
                  doubaoBusy ||
                  state === "logging_in" ||
                  state === "signed_out",
                onClick: () => onDoubaoAction("check"),
              },
              doubaoBusy ? "处理中…" : "检测登录状态",
            ),
            h(
              "button",
              {
                type: "button",
                disabled: installBusy || doubaoBusy || state === "signed_out",
                onClick: () => {
                  if (
                    window.confirm(
                      "清除本机保存的豆包登录态？已安装的 doubao-notify Skill 会保留，重新登录后可继续使用。",
                    )
                  )
                    onDoubaoAction("logout");
                },
              },
              "退出登录",
            ),
          ),
        doubaoError && h("p", { className: "error", role: "alert" }, doubaoError),
      );
    })(),
    !setupReport && !installError && h("p", { className: "muted" }, "正在检查安装状态…"),
    setupReport &&
      h(
        "div",
        { className: "notice small" },
        h(
          "p",
          null,
          `${SETUP_OVERALL[setupReport.overall] ?? setupReport.overall}${setupReport.version ? ` · ${installAgent === "claude" ? "Claude Code" : installAgent === "agy" ? "Antigravity" : installAgent === "hermes" ? "Hermes" : "Codex"} ${setupReport.version}` : ""}`,
        ),
      ),
    installAgent === "agy" &&
      h(
        "div",
        { className: "notice small setup-guide", "data-dsh-part": "agy-automations-guide" },
        h(
          "strong",
          null,
          (setupReport?.sessions?.online ?? 0) > 0
            ? `Antigravity Automations 插件已开启（在线 Sidecar：${setupReport.sessions.online} 个）`
            : "安装后请在 Antigravity 的 Automations 中开启插件",
        ),
        h(
          "p",
          { className: "muted small" },
          "完成本页「安装 / 修复」后，请打开 Antigravity 桌面端的 Automations（或 Settings → Customizations → Sidecars）面板，找到「DSH Agent Relay Bridge」并打开右侧开关（如下示意图）。",
        ),
        h(
          "p",
          { className: "muted small" },
          "仅使用主动通知（dsh-notify）或历史订阅时可不开启；向桌面/IDE 已有会话发消息或创建桌面可见会话时必须开启。",
        ),
        h("img", {
          src: AGY_AUTOMATIONS_GUIDE_IMAGE,
          alt: "在 Antigravity 的 Automations 面板开启 DSH Agent Relay Bridge 开关示意图",
          className: "setup-guide-img",
        }),
      ),
    installAgent === "hermes" &&
      h(
        "div",
        { className: "notice small setup-guide", "data-dsh-part": "hermes-headless-guide" },
        h("strong", null, "Hermes 采用无头后台接入，无需打开会话"),
        h(
          "p",
          { className: "muted small" },
          "完成本页「安装 / 修复」后，会将 dsh-notify、create-agent-notify 及勾选的接力 Skill 写入 Hermes 的 skills 目录。订阅进度直接只读 state.db，消息续接与新建任务直接经无头 hermes CLI 后台执行，无需开启桌面端、终端会话或 Sidecar。",
        ),
      ),
    installAgent === "codex" &&
      (() => {
        const codexItem = setupReport?.items?.find((i: any) => i.key === "codex");
        const psShim = setupReport?.items?.find((i: any) => i.key === "codex_ps_shim");
        if (codexItem?.status === "missing") {
          return h(
            "div",
            { className: "notice small setup-guide", "data-dsh-part": "codex-cli-guide" },
            h("strong", null, "未检测到 Codex CLI，首次安装将默认安装"),
            h(
              "p",
              { className: "muted small" },
              "仅安装了 Codex Desktop 时通常没有独立命令行工具。点击「安装 / 修复」将默认执行 npm install -g @openai/codex 安装 CLI，并同步配置通知 Skill。",
            ),
            h(
              "p",
              { className: "muted small" },
              "Windows 下如遇 PowerShell 执行策略拦截 npm 生成的 codex.ps1，安装时会自动备份移除 .ps1 并切换为同目录 codex.cmd（不修改系统执行策略）。",
            ),
          );
        }
        if (psShim && (psShim.status === "outdated" || psShim.status === "conflict")) {
          return h(
            "div",
            { className: "notice small setup-guide", "data-dsh-part": "codex-ps-shim-guide" },
            h(
              "strong",
              null,
              psShim.status === "outdated"
                ? "检测到 Windows PowerShell 拦截 codex.ps1"
                : "Windows PowerShell 脚本策略提示",
            ),
            h("p", { className: "muted small" }, psShim.message),
            psShim.status === "outdated" &&
              h(
                "p",
                { className: "muted small" },
                "点击「安装 / 修复」将备份移除该 .ps1，使 PowerShell 直接调用同目录 codex.cmd（不修改系统执行策略）。",
              ),
          );
        }
        return null;
      })(),
    h("details", { key: installAgent, className: "setup-details" },
      h("summary", null, h("span", { className: "collapsed" }, "展开安装详情"), h("span", { className: "expanded" }, "收起安装详情")),
      h(
        "p",
        { className: "muted" },
        installAgent === "claude"
          ? "为 Claude 一次配好接入：通知 Skill 与 create-agent-notify（创建和安装 Agent 接力 Skill）默认必装；另含 channel（把消息送进开在终端里的会话）。已正常的项不会改动，修改前自动备份。"
          : installAgent === "agy"
            ? "为 Antigravity 一次配好接入（兼容 macOS 与 Windows）：通知 Skill 与 create-agent-notify 默认必装，写入 ~/.gemini/config/skills；同时写入桌面桥接 Sidecar 配置。已正常的项不会改动，修改前自动备份。"
            : installAgent === "hermes"
              ? "为 Hermes 一次配好无头接入：通知 Skill 与 create-agent-notify 默认必装，写入 $HERMES_HOME/skills（macOS/Linux 默认 ~/.hermes/skills，Windows 默认 %LOCALAPPDATA%\\hermes\\skills）。订阅、主动通知、无头续接与后台新建均不依赖打开会话，不需要 channel 或 Sidecar。已正常的项不会改动，修改前自动备份。"
              : "为 Codex 一次配好接入：通知 Skill 与 create-agent-notify（创建和安装 Agent 接力 Skill）默认必装；若仅装了 Codex Desktop、缺少独立 CLI，首次安装默认执行 npm install -g @openai/codex；Windows 上若 PowerShell 策略拦截 codex.ps1，会自动备份移除 .ps1 以解析到 codex.cmd。订阅可选择已有桌面或 CLI 会话，不需要 channel。已正常的项不会改动，修改前自动备份。",
      ),
      h(
        "p",
        { className: "muted small" },
        "安装到上方选中的 Agent，共用 dsh-notify 的本机凭证。DSH 插件需保持运行；消息直接投递，不经 DSH 模型处理。取消勾选不会卸载已有 Skill。",
      ),
      setupReport?.agy_sandbox && h("p", null, `${setupReport.agy_sandbox.message}。勾选后将更新 ${setupReport.agy_sandbox.path}，设置 enableTerminalSandbox=true 和 toolPermission=proceed-in-sandbox。`),
      setupReport && h(
          "ul",
          null,
          ...setupReport.items.map((item: any) =>
            h(
              "li",
              {
                key: item.key,
                className:
                  item.status === "ok"
                    ? ""
                    : item.status === "conflict" || item.status === "unavailable"
                      ? "error"
                      : "warn",
              },
              `${SETUP_ITEM[item.key] ?? notifyCatalog.find((entry) => entry.name === item.key)?.label ?? item.key}：${SETUP_LABEL[item.status] ?? item.status} · ${item.message}`,
              item.backup ? h("span", { className: "muted" }, `（备份：${item.backup}）`) : null,
            ),
          ),
        ),
        setupReport?.sessions &&
          h(
            "p",
            { className: "muted" },
            installAgent === "agy"
              ? `在线桌面桥接 Sidecar：${setupReport.sessions.online} 个`
              : `已启用 channel 的会话：${setupReport.sessions.online} 个`,
          ),
        setupReport?.next_steps?.length > 0 &&
          h(
            "div",
            null,
            h("p", null, "下一步："),
            h(
              "ol",
              null,
              ...setupReport.next_steps.map((step: string, i: number) =>
                h("li", { key: i }, step),
              ),
            ),
          ),
      ),
    installAgent === "claude" &&
      probe &&
      h(
        "div",
        { className: "notice small" },
        probe.status === "waiting"
          ? h(
              "div",
              null,
              h("p", null, "连通测试进行中，请按以下步骤操作："),
              h(
                "ol",
                null,
                ...probe.instructions.map((step: string, i: number) =>
                  h("li", { key: i }, step),
                ),
              ),
            )
          : h("p", { className: probe.status === "acked" ? "" : "error" }, probe.message),
      ),
    setupMessage && h("p", { role: "status", className: "good" }, setupMessage),
    installError && h("p", { role: "alert", className: "error" }, installError),
    h(
      "footer",
      { className: "setup-actions" },
      h("button", { disabled: installBusy, onClick: () => onRunSetup("setup_check") }, "检查安装状态"),
      installAgent === "claude" &&
        h(
          "button",
          {
            disabled: installBusy || probe?.status === "waiting" || setupReport?.overall === "unavailable",
            onClick: onStartProbe,
          },
          probe?.status === "waiting" ? "等待新会话…" : "连通测试",
        ),
      installAgent === "claude" &&
        h(
          "button",
          {
            disabled: installBusy,
            onClick: () => {
              if (
                window.confirm(
                  "将删除 channel 配置（MCP 登记、规则、claude 函数、channel 凭证），通知 Skill 保留。继续？",
                )
              )
                onRunSetup("setup_uninstall");
            },
          },
          "卸载 channel",
        ),
      h(
        "button",
        {
          className: "primary",
          disabled: busy || installBusy || setupReport?.overall === "unavailable",
          onClick: () => onRunSetup("setup_install"),
        },
        installBusy
          ? "正在处理…"
          : setupReport?.overall === "ok"
            ? "重新检查并修复"
            : "安装 / 修复",
      ),
    ),
  );
}
