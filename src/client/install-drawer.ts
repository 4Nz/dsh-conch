import { createElement as h } from "react";
import { AGY_AUTOMATIONS_GUIDE_IMAGE } from "./agy-automations-image.js";
import { Drawer } from "./drawer.js";
import { SETUP_ITEM, SETUP_LABEL, SETUP_OVERALL } from "./format.js";
import {
  isTargetDetected,
  type DoubaoAccessView,
  type NotifySkillEntry,
  type ProbeState,
  type SetupOverview,
  type SetupReport,
} from "./types.js";

const DOUBAO_AUTH_LABEL: Record<string, string> = {
  signed_out: "未登录",
  logging_in: "等待登录",
  saved: "登录态已保存",
  connected: "已连接",
  expired: "登录已失效",
  unavailable: "暂不可用",
};

const NAV_AGENTS: readonly {
  id: string;
  name: string;
  sub: string;
  divider?: boolean;
}[] = [
  { id: "claude", name: "Claude Code", sub: "CLI · Channel" },
  { id: "codex", name: "Codex", sub: "Desktop / CLI" },
  { id: "agy", name: "Antigravity", sub: "Sidecar · 沙箱" },
  { id: "hermes", name: "Hermes", sub: "无头后台 CLI" },
  { id: "doubao", name: "豆包", sub: "独立账号接入", divider: true },
];

const LOCAL_AGENTS = NAV_AGENTS.filter((a) => a.id !== "doubao");

function agentDisplayName(agent: string): string {
  return NAV_AGENTS.find((a) => a.id === agent)?.name ?? agent;
}

function overallTone(overall?: string): "ok" | "warn" | "bad" | "idle" {
  if (overall === "ok" || overall === "changed") return "ok";
  if (overall === "needs_action") return "warn";
  if (overall === "unavailable") return "bad";
  return "idle";
}

function navStatusMeta(
  id: string,
  overview: SetupOverview | null,
  doubaoAuth: DoubaoAccessView | null | undefined,
): { tone: "ok" | "warn" | "bad" | "idle"; text: string } {
  if (id === "doubao") {
    const state = doubaoAuth?.state ?? overview?.doubao?.auth.state;
    if (state === "connected") return { tone: "ok", text: "已连接" };
    if (state === "saved") return { tone: "ok", text: "已保存" };
    if (state === "logging_in") return { tone: "warn", text: "等待登录" };
    if (state === "expired") return { tone: "bad", text: "已失效" };
    if (state === "unavailable") return { tone: "bad", text: "不可用" };
    return { tone: "idle", text: "未登录" };
  }
  const row = overview?.agents?.find((a) => a.agent === id);
  if (!row) return { tone: "idle", text: "待检查" };
  if (!row.configured) {
    return row.detected
      ? { tone: "idle", text: "可接入" }
      : { tone: "idle", text: "未接入" };
  }
  if (row.conflict.length > 0 || row.overall === "unavailable")
    return { tone: "bad", text: "异常" };
  if (row.outdated.length > 0 || row.missing.length > 0)
    return { tone: "warn", text: "需处理" };
  return { tone: "ok", text: "已就绪" };
}

export interface InstallDrawerContext {
  busy: boolean;
  installAgent: string;
  notifyCatalog: NotifySkillEntry[];
  optionalSkills: string[];
  installBusy: boolean;
  setupSyncBusy?: boolean;
  enableAgySandbox: boolean;
  onToggleSandbox: (enabled: boolean) => void;
  setupOverview?: SetupOverview | null;
  setupReport: SetupReport | null;
  probe: ProbeState | null;
  doubaoAuth?: DoubaoAccessView | null;
  doubaoBusy?: boolean;
  doubaoError?: string;
  doubaoDistributing?: string | null;
  onDoubaoAction?: (action: "login" | "check" | "cancel" | "logout") => void;
  onInstallDoubaoToAgent?: (agent: string) => void;
  onSyncAll?: () => void;
  installError: string;
  setupMessage: string;
  onClose: () => void;
  onChangeAgent: (agent: string) => void;
  onToggleOptionalSkill: (name: string, checked: boolean) => void;
  onRunSetup: (
    endpoint: "setup_check" | "setup_install" | "setup_uninstall",
  ) => void;
  onStartProbe: () => void;
}

export function renderInstallDrawer(ctx: InstallDrawerContext) {
  const {
    busy,
    installAgent,
    notifyCatalog,
    optionalSkills,
    installBusy,
    setupSyncBusy = false,
    enableAgySandbox,
    onToggleSandbox,
    setupOverview = null,
    setupReport,
    probe,
    doubaoAuth,
    doubaoBusy = false,
    doubaoError = "",
    doubaoDistributing = null,
    onDoubaoAction,
    onInstallDoubaoToAgent,
    onSyncAll,
    installError,
    setupMessage,
    onClose,
    onChangeAgent,
    onToggleOptionalSkill,
    onRunSetup,
    onStartProbe,
  } = ctx;

  const resolvedDoubaoAuth =
    doubaoAuth ?? setupReport?.doubao_auth ?? setupOverview?.doubao?.auth ?? null;
  const doubaoReady =
    resolvedDoubaoAuth?.state === "connected" ||
    resolvedDoubaoAuth?.state === "saved";

  const overviewAgents = Array.isArray(setupOverview?.agents)
    ? setupOverview.agents
    : null;
  const readyCount = overviewAgents
    ? overviewAgents.filter(
        (a) =>
          a.configured &&
          a.outdated.length === 0 &&
          a.missing.length === 0 &&
          a.conflict.length === 0 &&
          a.overall !== "unavailable",
      ).length + (doubaoReady ? 1 : 0)
    : null;
  const attentionCount = overviewAgents
    ? overviewAgents.filter(
        (a) =>
          a.configured &&
          (a.outdated.length > 0 ||
            a.missing.length > 0 ||
            a.conflict.length > 0 ||
            a.overall === "unavailable"),
      ).length + (resolvedDoubaoAuth?.state === "expired" ? 1 : 0)
    : 0;

  const headerExtra = h(
    "div",
    { className: "row" },
    readyCount !== null &&
      h(
        "span",
        {
          className: `setup-pill ${attentionCount > 0 ? "warn" : readyCount > 0 ? "ok" : "idle"}`,
        },
        attentionCount > 0
          ? `${readyCount}/5 已就绪 · ${attentionCount} 项需处理`
          : `${readyCount}/5 已就绪`,
      ),
    attentionCount > 0 &&
      onSyncAll &&
      h(
        "button",
        {
          type: "button",
          className: "small",
          disabled: busy || installBusy || setupSyncBusy,
          onClick: onSyncAll,
        },
        setupSyncBusy ? "正在同步…" : "一键修复已接入项",
      ),
  );

  const navRail = h(
    "aside",
    { className: "setup-nav", "aria-label": "Agent 接入列表" },
    h("div", { className: "setup-nav-title" }, "选择要接入的 Agent"),
    ...NAV_AGENTS.flatMap((entry) => {
      const meta = navStatusMeta(entry.id, setupOverview, resolvedDoubaoAuth);
      const active = installAgent === entry.id;
      const nodes = [];
      if (entry.divider) {
        nodes.push(h("div", { key: `${entry.id}-div`, className: "setup-nav-divider" }));
      }
      nodes.push(
        h(
          "button",
          {
            key: entry.id,
            type: "button",
            className: `setup-nav-item${active ? " active" : ""}`,
            "data-dsh-part": "setup-agent-tab",
            "data-agent": entry.id,
            "aria-pressed": active,
            disabled: installBusy,
            onClick: () => onChangeAgent(entry.id),
          },
          h(
            "span",
            { className: "setup-nav-main" },
            h(
              "span",
              { className: "setup-nav-name" },
              h("span", { className: `setup-dot ${meta.tone}` }),
              entry.name,
            ),
            h("span", { className: "setup-nav-sub" }, entry.sub),
          ),
          h("span", { className: `setup-pill ${meta.tone}` }, meta.text),
        ),
      );
      return nodes;
    }),
    h(
      "div",
      { className: "setup-nav-foot" },
      "共用本机私有凭证，已正常的项不会覆盖，修改前自动备份。",
    ),
  );

  function renderDoubaoPane() {
    const auth = resolvedDoubaoAuth ?? {
      state: "signed_out",
      message: "正在读取豆包登录状态…",
    };
    const state = auth.state;
    const tone = navStatusMeta("doubao", setupOverview, auth).tone;
    return h(
      "div",
      { className: "setup-pane" },
      h(
        "div",
        { className: "setup-scroll" },
        h(
          "div",
          { className: "setup-card" },
          h(
            "div",
            { className: "setup-card-head" },
            h(
              "div",
              { className: "row" },
              h("strong", null, "豆包（Doubao）"),
              h(
                "span",
                { className: `setup-pill ${tone}` },
                DOUBAO_AUTH_LABEL[state] ?? state,
              ),
            ),
          ),
          h(
            "p",
            { className: "muted small" },
            "单向多轮对话与实时信息检索接入，无需工作目录，与 TeamRelay 共用本机登录态。",
          ),
        ),
        h(
          "div",
          {
            className: "setup-card",
            "data-dsh-part": "doubao-auth-guide",
          },
          h(
            "div",
            { className: "setup-card-head" },
            h(
              "strong",
              { className: "setup-card-title" },
              `豆包登录态：${DOUBAO_AUTH_LABEL[state] ?? state}`,
            ),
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
                      className: ["signed_out", "expired", "unavailable"].includes(
                        state,
                      )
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
            ),
          doubaoError &&
            h("p", { className: "error small", role: "alert" }, doubaoError),
        ),
        h(
          "div",
          { className: "setup-section", "data-dsh-part": "doubao-distribution" },
          h(
            "div",
            { className: "setup-section-head" },
            h(
              "span",
              { className: "setup-section-title" },
              "从其他 Agent 呼叫豆包（doubao-notify 分发状态）",
            ),
            h(
              "span",
              { className: "muted small" },
              "一键向本地 Agent 补装 doubao-notify",
            ),
          ),
          h(
            "div",
            { className: "setup-dist-grid" },
            ...LOCAL_AGENTS.map((entry) => {
              const row = setupOverview?.agents?.find(
                (a) => a.agent === entry.id,
              );
              const hasSkill =
                row?.installed_optional_skills?.includes("doubao-notify") ??
                false;
              const detected = row ? Boolean(row.detected || row.configured) : true;
              const isBusyThis = doubaoDistributing === entry.id;
              return h(
                "div",
                { key: entry.id, className: "setup-dist-row" },
                h(
                  "div",
                  { className: "row" },
                  h("span", {
                    className: `setup-dot ${hasSkill ? "ok" : detected ? "idle" : "idle"}`,
                  }),
                  h(
                    "span",
                    { className: "small" },
                    entry.name,
                    !detected &&
                      h("span", { className: "muted" }, "（未检测到）"),
                  ),
                ),
                hasSkill
                  ? h("span", { className: "setup-pill ok" }, "已安装")
                  : onInstallDoubaoToAgent &&
                      h(
                        "button",
                        {
                          type: "button",
                          disabled:
                            busy ||
                            installBusy ||
                            doubaoBusy ||
                            Boolean(doubaoDistributing),
                          onClick: () => onInstallDoubaoToAgent(entry.id),
                        },
                        isBusyThis ? "补装中…" : "一键补装",
                      ),
              );
            }),
          ),
        ),
        setupMessage &&
          h("p", { role: "status", className: "good small" }, setupMessage),
        installError &&
          h("p", { role: "alert", className: "error small" }, installError),
      ),
      h(
        "footer",
        { className: "setup-actions" },
        h(
          "div",
          { className: "setup-actions-left" },
          onDoubaoAction &&
            h(
              "button",
              {
                type: "button",
                className: "danger-btn",
                disabled:
                  installBusy || doubaoBusy || state === "signed_out",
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
        h(
          "div",
          { className: "setup-actions-right" },
          onDoubaoAction &&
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
          onDoubaoAction &&
            h(
              "button",
              {
                type: "button",
                className: "primary",
                disabled: installBusy || doubaoBusy || state === "logging_in",
                onClick: () => onDoubaoAction("login"),
              },
              state === "logging_in"
                ? "等待登录…"
                : ["saved", "connected", "expired"].includes(state)
                  ? "重新登录豆包"
                  : "登录豆包",
            ),
        ),
      ),
    );
  }

  function renderAgentSpecificCard() {
    if (installAgent === "claude") {
      return h(
        "div",
        { className: "setup-card", "data-dsh-part": "claude-channel-card" },
        h(
          "div",
          { className: "setup-card-head" },
          h(
            "div",
            null,
            h("strong", { className: "setup-card-title" }, "Claude Channel（向终端内会话发送消息）"),
            h(
              "p",
              { className: "muted small" },
              `已启用 channel 的会话：${setupReport?.sessions?.online ?? 0} 个 · 首次安装或更新后需重开终端生效`,
            ),
          ),
          h(
            "button",
            {
              type: "button",
              disabled:
                installBusy ||
                probe?.status === "waiting" ||
                setupReport?.overall === "unavailable",
              onClick: onStartProbe,
            },
            probe?.status === "waiting" ? "等待新会话…" : "连通测试",
          ),
        ),
        probe &&
          (probe.status === "waiting"
            ? h(
                "div",
                { className: "small" },
                h("p", null, "连通测试进行中，请按以下步骤操作："),
                h(
                  "ol",
                  null,
                  ...probe.instructions.map((step, i) => h("li", { key: i }, step)),
                ),
              )
            : probe.status !== "idle" &&
              h(
                "p",
                { className: probe.status === "acked" ? "good small" : "error small" },
                probe.message,
              )),
      );
    }

    if (installAgent === "agy") {
      const online = setupReport?.sessions?.online ?? 0;
      return h(
        "div",
        {
          className: "setup-card",
          "data-dsh-part": "agy-automations-guide",
        },
        h(
          "div",
          { className: "setup-card-head" },
          h(
            "strong",
            { className: "setup-card-title" },
            online > 0
              ? `Antigravity Automations 插件已开启（在线 Sidecar：${online} 个）`
              : "安装后请在 Antigravity 的 Automations 中开启插件",
          ),
          h(
            "span",
            { className: `setup-pill ${online > 0 ? "ok" : "warn"}` },
            online > 0 ? `Sidecar 在线 (${online})` : "待开启开关",
          ),
        ),
        h(
          "p",
          { className: "muted small" },
          "完成本页「安装 / 修复」后，请打开 Antigravity 桌面端的 Automations（或 Settings → Customizations → Sidecars）面板，找到「DSH Agent Relay Bridge」并打开右侧开关（仅主动通知或历史订阅时可不开启）。",
        ),
        h("img", {
          src: AGY_AUTOMATIONS_GUIDE_IMAGE,
          alt: "在 Antigravity 的 Automations 面板开启 DSH Agent Relay Bridge 开关示意图",
          className: "setup-guide-img",
        }),
        setupReport?.agy_sandbox &&
          h(
            "div",
            null,
            h(
              "label",
              { className: "setup-sandbox-row" },
              h("input", {
                type: "checkbox",
                checked:
                  setupReport.agy_sandbox.status === "ok" || enableAgySandbox,
                disabled:
                  installBusy || setupReport.agy_sandbox.status !== "missing",
                onChange: (e: any) => onToggleSandbox(e.target.checked),
              }),
              h(
                "span",
                { className: "setup-skill-meta" },
                h(
                  "span",
                  { className: "setup-skill-name" },
                  "允许 agy CLI 在沙箱内自动执行终端命令",
                ),
                h(
                  "span",
                  { className: "setup-skill-desc" },
                  "建议在需要主动创建 agy 后台会话时启用。此设置影响当前用户的所有 agy CLI 会话。",
                ),
              ),
            ),
            setupReport.agy_sandbox.status !== "missing" &&
              h(
                "p",
                { className: "muted small", style: { paddingLeft: "22px" } },
                setupReport.agy_sandbox.message,
              ),
          ),
      );
    }

    if (installAgent === "hermes") {
      return h(
        "div",
        {
          className: "setup-card",
          "data-dsh-part": "hermes-headless-guide",
        },
        h("strong", { className: "setup-card-title" }, "Hermes 采用无头后台接入，无需打开会话"),
        h(
          "p",
          { className: "muted small" },
          "完成本页「安装 / 修复」后，会将 dsh-notify、create-agent-notify 及勾选的接力 Skill 写入 Hermes 的 skills 目录。订阅进度直接只读 state.db，消息续接与新建任务直接经无头 hermes CLI 后台执行，无需开启桌面端、终端会话或 Sidecar。",
        ),
      );
    }

    if (installAgent === "codex") {
      const codexItem = setupReport?.items?.find((i) => i.key === "codex");
      const psShim = setupReport?.items?.find((i) => i.key === "codex_ps_shim");
      if (codexItem?.status === "missing") {
        return h(
          "div",
          { className: "setup-card", "data-dsh-part": "codex-cli-guide" },
          h("strong", { className: "setup-card-title" }, "未检测到 Codex CLI，首次安装将默认安装"),
          h(
            "p",
            { className: "muted small" },
            "仅安装了 Codex Desktop 时通常没有独立命令行工具。点击「安装 / 修复」将默认执行 npm install -g @openai/codex 安装 CLI，并同步配置通知 Skill；Windows 下如遇 codex.ps1 策略拦截将自动备份移除并切换为 codex.cmd。",
          ),
        );
      }
      if (
        psShim &&
        (psShim.status === "outdated" || psShim.status === "conflict")
      ) {
        return h(
          "div",
          { className: "setup-card", "data-dsh-part": "codex-ps-shim-guide" },
          h(
            "strong",
            { className: "setup-card-title" },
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
      return h(
        "div",
        { className: "setup-card" },
        h("strong", { className: "setup-card-title" }, "Codex CLI 与本机 Daemon"),
        h(
          "p",
          { className: "muted small" },
          "无需 channel，订阅与消息发送直接复用 Codex 桌面端/CLI 与本机 daemon。",
        ),
      );
    }

    return null;
  }

  function renderLocalAgentPane() {
    const installedSet = new Set(setupReport?.installed_optional_skills ?? []);
    const pendingItems = (setupReport?.items ?? []).filter(
      (i) => i.status !== "ok",
    );

    return h(
      "div",
      { className: "setup-pane" },
      h(
        "div",
        { className: "setup-scroll" },
        !setupReport &&
          !installError &&
          h("p", { className: "muted" }, "正在检查安装状态…"),
        setupReport &&
          h(
            "div",
            { className: "setup-card" },
            h(
              "div",
              { className: "setup-card-head" },
              h(
                "div",
                { className: "row" },
                h(
                  "strong",
                  null,
                  `${agentDisplayName(installAgent)}${setupReport.version ? ` ${setupReport.version}` : ""}`,
                ),
                h(
                  "span",
                  { className: `setup-pill ${overallTone(setupReport.overall)}` },
                  SETUP_OVERALL[setupReport.overall] ?? setupReport.overall,
                ),
              ),
            ),
            h(
              "p",
              { className: "muted small" },
              "默认必装 dsh-notify（通知 DSH）与 create-agent-notify（接力管理），已正常的项不会改动。",
            ),
          ),
        renderAgentSpecificCard(),
        notifyCatalog.length > 0 &&
          h(
            "div",
            { className: "setup-section", "data-dsh-part": "setup-skill-grid" },
            h(
              "div",
              { className: "setup-section-head" },
              h(
                "span",
                { className: "setup-section-title" },
                "可选接力 Skill（已按本机实测自动勾选）",
              ),
              h(
                "span",
                { className: "muted small" },
                "取消勾选不会卸载已有 Skill",
              ),
            ),
            h(
              "div",
              { className: "setup-skill-grid" },
              ...notifyCatalog.map((entry) => {
                const { name, label, available, reason, target_agent } = entry;
                const checked = optionalSkills.includes(name);
                const alreadyInstalled = installedSet.has(name);
                const detected = isTargetDetected(setupOverview, target_agent);
                const showDoubaoJump =
                  checked &&
                  name === "doubao-notify" &&
                  !doubaoReady;
                const showAgyJump =
                  checked &&
                  name === "agy-notify" &&
                  installAgent !== "agy";
                let badge: { tone: "ok" | "warn" | "idle"; text: string } | null =
                  null;
                if (alreadyInstalled) {
                  badge = { tone: "ok", text: "已安装" };
                } else if (!available) {
                  badge = { tone: "idle", text: reason ?? "暂不可用" };
                } else if (target_agent === installAgent) {
                  badge = { tone: "idle", text: "当前 Agent" };
                } else if (setupOverview) {
                  if (detected) {
                    badge = {
                      tone: "ok",
                      text:
                        target_agent === "doubao"
                          ? "豆包已登录"
                          : "本机已检测到",
                    };
                  } else {
                    badge = {
                      tone: "idle",
                      text:
                        target_agent === "doubao"
                          ? "豆包未登录"
                          : "本机未检测到",
                    };
                  }
                }
                return h(
                  "div",
                  {
                    key: name,
                    className: `setup-skill-card${checked ? " checked" : ""}${!available ? " disabled" : ""}`,
                  },
                  h(
                    "label",
                    { className: "setup-skill-check" },
                    h("input", {
                      type: "checkbox",
                      disabled: installBusy || !available,
                      checked,
                      onChange: (e: any) =>
                        onToggleOptionalSkill(name, e.target.checked),
                    }),
                    h(
                      "span",
                      { className: "setup-skill-meta" },
                      h("span", { className: "setup-skill-name" }, name),
                      h(
                        "span",
                        { className: "setup-skill-desc" },
                        `${label}${available ? "" : `（${reason}）`}`,
                      ),
                    ),
                  ),
                  (badge || showDoubaoJump || showAgyJump) &&
                    h(
                      "div",
                      { className: "setup-skill-tags" },
                      badge &&
                        h(
                          "span",
                          { className: `setup-pill ${badge.tone}` },
                          badge.text,
                        ),
                      showDoubaoJump &&
                        h(
                          "button",
                          {
                            type: "button",
                            className: "setup-jump",
                            onClick: () => onChangeAgent("doubao"),
                          },
                          "豆包未登录 · 去登录 ↗",
                        ),
                      showAgyJump &&
                        h(
                          "button",
                          {
                            type: "button",
                            className: "setup-jump subtle",
                            onClick: () => onChangeAgent("agy"),
                          },
                          "配置 agy 沙箱 ↗",
                        ),
                    ),
                );
              }),
            ),
          ),
        pendingItems.length > 0 &&
          h(
            "div",
            { className: "setup-card", "data-dsh-part": "setup-pending-items" },
            h(
              "strong",
              { className: "setup-card-title" },
              `待处理项（${pendingItems.length}）`,
            ),
            ...pendingItems.map((item) =>
              h(
                "div",
                { key: item.key, className: "setup-check-row" },
                h("span", {
                  className: `setup-dot ${item.status === "conflict" || item.status === "unavailable" ? "bad" : "warn"}`,
                  style: { marginTop: "6px" },
                }),
                h(
                  "div",
                  null,
                  h(
                    "strong",
                    null,
                    `${SETUP_ITEM[item.key] ?? notifyCatalog.find((entry) => entry.name === item.key)?.label ?? item.key}：${SETUP_LABEL[item.status] ?? item.status}`,
                  ),
                  h("div", { className: "muted" }, item.message),
                ),
              ),
            ),
          ),
        h(
          "details",
          { key: installAgent, className: "setup-details setup-card" },
          h(
            "summary",
            null,
            h(
              "span",
              { className: "collapsed" },
              setupReport
                ? `展开全部检查与安装详情（共 ${setupReport.items.length} 项）`
                : "展开安装详情",
            ),
            h("span", { className: "expanded" }, "收起安装详情"),
          ),
          h(
            "p",
            { className: "muted small" },
            installAgent === "claude"
              ? "为 Claude 一次配好接入：通知 Skill 与 create-agent-notify 默认必装；另含 channel（把消息送进开在终端里的会话）。已正常的项不会改动，修改前自动备份。"
              : installAgent === "agy"
                ? "为 Antigravity 一次配好接入（兼容 macOS 与 Windows）：通知 Skill 与 create-agent-notify 默认必装，写入 ~/.gemini/config/skills；同时写入桌面桥接 Sidecar 配置。已正常的项不会改动，修改前自动备份。"
                : installAgent === "hermes"
                  ? "为 Hermes 一次配好无头接入：通知 Skill 与 create-agent-notify 默认必装，写入 $HERMES_HOME/skills。订阅、主动通知、无头续接与后台新建均不依赖打开会话，不需要 channel 或 Sidecar。"
                  : "为 Codex 一次配好接入：通知 Skill 与 create-agent-notify 默认必装；若仅装了 Codex Desktop、缺少独立 CLI，首次安装默认执行 npm install -g @openai/codex；Windows 上若 PowerShell 策略拦截 codex.ps1，会自动备份移除 .ps1 以解析到 codex.cmd。",
          ),
          setupReport?.agy_sandbox &&
            installAgent === "agy" &&
            h(
              "p",
              { className: "muted small" },
              `${setupReport.agy_sandbox.message}。勾选后将更新 ${setupReport.agy_sandbox.path}，设置 enableTerminalSandbox=true 和 toolPermission=proceed-in-sandbox。`,
            ),
          setupReport &&
            h(
              "ul",
              { className: "small" },
              ...setupReport.items.map((item) =>
                h(
                  "li",
                  {
                    key: item.key,
                    className:
                      item.status === "ok"
                        ? ""
                        : item.status === "conflict" ||
                            item.status === "unavailable"
                          ? "error"
                          : "warn",
                  },
                  `${SETUP_ITEM[item.key] ?? notifyCatalog.find((entry) => entry.name === item.key)?.label ?? item.key}：${SETUP_LABEL[item.status] ?? item.status} · ${item.message}`,
                  item.backup
                    ? h("span", { className: "muted" }, `（备份：${item.backup}）`)
                    : null,
                ),
              ),
            ),
          setupReport?.next_steps &&
            setupReport.next_steps.length > 0 &&
            h(
              "div",
              { className: "small" },
              h("p", null, "下一步："),
              h(
                "ol",
                null,
                ...setupReport.next_steps.map((step, i) =>
                  h("li", { key: i }, step),
                ),
              ),
            ),
        ),
        setupMessage &&
          h("p", { role: "status", className: "good small" }, setupMessage),
        installError &&
          h("p", { role: "alert", className: "error small" }, installError),
      ),
      h(
        "footer",
        { className: "setup-actions" },
        h(
          "div",
          { className: "setup-actions-left" },
          installAgent === "claude" &&
            h(
              "button",
              {
                type: "button",
                className: "danger-btn",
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
        ),
        h(
          "div",
          { className: "setup-actions-right" },
          h(
            "button",
            {
              type: "button",
              disabled: installBusy,
              onClick: () => onRunSetup("setup_check"),
            },
            "检查安装状态",
          ),
          h(
            "button",
            {
              type: "button",
              className: "primary",
              disabled:
                busy || installBusy || setupReport?.overall === "unavailable",
              onClick: () => onRunSetup("setup_install"),
            },
            installBusy
              ? "正在处理…"
              : setupReport?.overall === "ok"
                ? "重新检查并修复"
                : "安装 / 修复",
          ),
        ),
      ),
    );
  }

  return h(
    Drawer,
    {
      title: "前置安装接入",
      className: "drawer drawer-wide",
      headerExtra,
      onClose,
    },
    h(
      "div",
      { className: "setup-shell" },
      navRail,
      installAgent === "doubao" ? renderDoubaoPane() : renderLocalAgentPane(),
    ),
  );
}
