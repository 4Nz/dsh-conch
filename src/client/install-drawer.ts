import { createElement as h } from "react";
import { AGY_AUTOMATIONS_GUIDE_IMAGE } from "./agy-automations-image.js";
import type { DoubaoInstallProgress } from "../adapters/doubao/mode-types.js";
import { Drawer } from "./drawer.js";
import { agentMark } from "./panel-icons.js";
import { SETUP_ITEM, SETUP_LABEL, SETUP_OVERALL } from "./format.js";
import {
  isTargetDetected,
  type DoubaoAccessView,
  type DoubaoCliPermissionMode,
  type DoubaoMode,
  type DoubaoModeConfig,
  type DoubaoModePatch,
  type NotifySkillEntry,
  type ProbeState,
  type SetupDoubaoCliStatus,
  type SetupOverview,
  type SetupReport,
  type WorkBuddyMode,
  type WorkBuddyStatusView,
} from "./types.js";

const WORKBUDDY_STATE_LABEL: Record<string, string> = {
  unconfigured: "未配置",
  unauthorized: "待授权",
  authorizing: "等待授权",
  authorized: "已授权",
  expired: "已过期",
  offline: "本地助理离线",
  unavailable: "暂不可用",
};

const WORKBUDDY_REMOTE_STATE_LABEL: Record<string, string> = {
  channel_not_configured: "未配置通道",
  cli_missing: "未安装 CLI",
  cli_not_logged_in: "待登录",
  app_mismatch: "应用不一致",
  chat_not_found: "待私聊",
  ready: "已就绪",
};

const DOUBAO_AUTH_LABEL: Record<string, string> = {
  signed_out: "未登录",
  logging_in: "等待登录",
  saved: "登录态已保存",
  connected: "已连接",
  expired: "登录已失效",
  unavailable: "暂不可用",
};

const DOUBAO_CLI_MODELS = [
  "Auto",
  "豆包 2.2 Turbo",
  "豆包 2.1 Lite",
  "DeepSeek V4 Pro",
  "DeepSeek V4.1 Flash",
  "Qwen 4 Max",
  "Kimi K3.1 Pro",
];

const DOUBAO_CLI_PERMISSIONS: readonly {
  value: DoubaoCliPermissionMode;
  label: string;
}[] = [
  { value: "ask_always", label: "ask_always（默认 · 安全沙箱）" },
  { value: "ask_risky", label: "ask_risky（高风险操作确认）" },
  { value: "always_allow", label: "always_allow（允许工具操作，适合双向回传）" },
];

function copyCommand(command: string) {
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      void navigator.clipboard.writeText(command);
    }
  } catch {
    /* 剪贴板不可用时用户可直接从命令块复制 */
  }
}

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
  { id: "grok", name: "Grok", sub: "无头后台 CLI" },
  { id: "doubao", name: "豆包", sub: "独立账号接入", divider: true },
  { id: "workbuddy", name: "WorkBuddy", sub: "远程通道 · 飞书" },
];

const LOCAL_AGENTS = NAV_AGENTS.filter(
  (a) => a.id !== "doubao" && a.id !== "workbuddy",
);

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
  doubaoMode: DoubaoMode,
  doubaoCli: SetupDoubaoCliStatus | null | undefined,
  workbuddyStatus?: WorkBuddyStatusView | null,
): { tone: "ok" | "warn" | "bad" | "idle"; text: string } {
  if (id === "workbuddy") {
    const mode =
      workbuddyStatus?.mode ?? overview?.workbuddy?.mode ?? "remote-channel";
    const state = workbuddyStatus?.state ?? overview?.workbuddy?.state ?? "unconfigured";
    const online = workbuddyStatus?.online ?? overview?.workbuddy?.online ?? null;
    if (mode === "remote-channel") {
      if (state === "authorized") return { tone: "ok", text: "已就绪" };
      if (state === "unauthorized") return { tone: "warn", text: "待登录" };
      if (state === "offline") return { tone: "warn", text: "待私聊" };
      if (state === "unavailable") return { tone: "bad", text: "不可用" };
      return { tone: "idle", text: "未配置" };
    }
    if (state === "authorized") {
      return { tone: "ok", text: online === true ? "在线" : "已授权" };
    }
    if (state === "authorizing") return { tone: "warn", text: "授权中" };
    if (state === "unauthorized") return { tone: "warn", text: "待授权" };
    if (state === "expired") return { tone: "bad", text: "已过期" };
    if (state === "offline") return { tone: "warn", text: "离线" };
    if (state === "unavailable") return { tone: "bad", text: "不可用" };
    return { tone: "idle", text: "未配置" };
  }
  if (id === "doubao") {
    if (doubaoMode === "cli") {
      const cli = doubaoCli ?? overview?.doubao?.cli;
      if (!cli) return { tone: "idle", text: "待检测" };
      if (!cli.installed || cli.state === "not_installed")
        return { tone: "idle", text: "未安装" };
      if (cli.state === "connected") return { tone: "ok", text: "已就绪" };
      if (cli.state === "expired") return { tone: "bad", text: "已失效" };
      if (cli.state === "signed_out") return { tone: "warn", text: "待扫码" };
      return { tone: "bad", text: "不可用" };
    }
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
  if (row.outdated.length > 0 || row.missing.length > 0) {
    if (
      id === "grok" &&
      [...row.missing, ...row.outdated].every((item) => item.key === "grok_auth")
    ) {
      return { tone: "warn", text: "待登录" };
    }
    return { tone: "warn", text: "需处理" };
  }
  return { tone: "ok", text: "已就绪" };
}

export interface InstallDrawerContext {
  inline?: boolean;
  generalPane?: any;
  busy: boolean;
  installAgent: string;
  notifyCatalog: NotifySkillEntry[];
  optionalSkills: string[];
  installBusy: boolean;
  setupSyncBusy?: boolean;
  enableAgySandbox: boolean;
  onToggleSandbox: (enabled: boolean) => void;
  setupOverview?: SetupOverview | null;
  recentInstalledSkills?: Record<string, string[]>;
  setupReport: SetupReport | null;
  probe: ProbeState | null;
  doubaoAuth?: DoubaoAccessView | null;
  doubaoModeConfig?: DoubaoModeConfig;
  doubaoModeBusy?: boolean;
  doubaoBusy?: boolean;
  doubaoError?: string;
  doubaoDistributing?: string | null;
  onDoubaoAction?: (action: "login" | "check" | "cancel" | "logout") => void;
  onUpdateDoubaoMode?: (patch: DoubaoModePatch) => void;
  cliProgress?: DoubaoInstallProgress | null;
  onInstallDoubaoCli?: () => void;
  onLaunchDoubaoCliLogin?: () => void;
  onInstallDoubaoToAgent?: (agent: string) => void;
  workbuddyStatus?: WorkBuddyStatusView | null;
  workbuddyDraft?: {
    client_id: string;
    client_secret: string;
    redirect_uri: string;
    api_base_url: string;
    callback_input: string;
  };
  workbuddyBusy?: boolean;
  workbuddyTesting?: boolean;
  workbuddyError?: string;
  workbuddyDistributing?: string | null;
  onSetWorkBuddyMode?: (mode: WorkBuddyMode) => void;
  onDiscoverWorkBuddy?: () => void;
  onTestWorkBuddyConnection?: () => void;
  onUpdateWorkBuddyDraft?: (
    patch: Partial<{
      client_id: string;
      client_secret: string;
      redirect_uri: string;
      api_base_url: string;
      callback_input: string;
    }>,
  ) => void;
  onSaveWorkBuddyConfig?: () => void;
  onResetWorkBuddyConfig?: () => void;
  onWorkBuddyAction?: (
    action: "auth_start" | "auth_cancel" | "check" | "disconnect",
  ) => void;
  onCompleteWorkBuddyAuth?: () => void;
  onInstallWorkBuddyToAgent?: (agent: string) => void;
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
    inline = false,
    generalPane = null,
    busy,
    installAgent,
    notifyCatalog,
    optionalSkills,
    installBusy,
    setupSyncBusy = false,
    enableAgySandbox,
    onToggleSandbox,
    setupOverview = null,
    recentInstalledSkills = {},
    setupReport,
    probe,
    doubaoAuth,
    doubaoModeConfig,
    doubaoModeBusy = false,
    doubaoBusy = false,
    doubaoError = "",
    doubaoDistributing = null,
    onDoubaoAction,
    onUpdateDoubaoMode,
    cliProgress,
    onInstallDoubaoCli,
    onLaunchDoubaoCliLogin,
    onInstallDoubaoToAgent,
    workbuddyStatus = null,
    workbuddyDraft = {
      client_id: "",
      client_secret: "",
      redirect_uri: "http://127.0.0.1:18765/workbuddy/callback",
      api_base_url: "https://open.workbuddy.cn",
      callback_input: "",
    },
    workbuddyBusy = false,
    workbuddyTesting = false,
    workbuddyError = "",
    workbuddyDistributing = null,
    onSetWorkBuddyMode,
    onDiscoverWorkBuddy,
    onTestWorkBuddyConnection,
    onUpdateWorkBuddyDraft,
    onSaveWorkBuddyConfig,
    onResetWorkBuddyConfig,
    onWorkBuddyAction,
    onCompleteWorkBuddyAuth,
    onInstallWorkBuddyToAgent,
    onSyncAll,
    installError,
    setupMessage,
    onClose,
    onChangeAgent,
    onToggleOptionalSkill,
    onRunSetup,
    onStartProbe,
  } = ctx;

  const activeDoubaoMode: DoubaoMode =
    doubaoModeConfig?.mode ?? setupOverview?.doubao?.mode ?? "web";
  const installingCli = installAgent === "doubao" && activeDoubaoMode === "cli" &&
    (cliProgress?.stage === "checking" || cliProgress?.stage === "installing" || cliProgress?.stage === "verifying");
  const resolvedDoubaoCli: SetupDoubaoCliStatus | null =
    setupReport?.doubao_cli ?? setupOverview?.doubao?.cli ?? null;
  const resolvedDoubaoAuth =
    doubaoAuth ?? setupReport?.doubao_auth ?? setupOverview?.doubao?.auth ?? null;
  const doubaoReady =
    activeDoubaoMode === "cli"
      ? Boolean(resolvedDoubaoCli?.installed && resolvedDoubaoCli?.state === "connected")
      : resolvedDoubaoAuth?.state === "connected" ||
        resolvedDoubaoAuth?.state === "saved";
  const activeWorkBuddyMode: WorkBuddyMode =
    workbuddyStatus?.mode ?? setupOverview?.workbuddy?.mode ?? "remote-channel";
  const resolvedWorkBuddyState =
    workbuddyStatus?.state ?? setupOverview?.workbuddy?.state ?? "unconfigured";
  const workbuddyReady = resolvedWorkBuddyState === "authorized";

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
      ).length +
      (doubaoReady ? 1 : 0) +
      (workbuddyReady ? 1 : 0)
    : null;
  const attentionCount = overviewAgents
    ? overviewAgents.filter(
        (a) =>
          a.configured &&
          (a.outdated.length > 0 ||
            a.missing.length > 0 ||
            a.conflict.length > 0 ||
            a.overall === "unavailable"),
      ).length +
      (resolvedDoubaoAuth?.state === "expired" ? 1 : 0) +
      (resolvedWorkBuddyState === "expired" ? 1 : 0)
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
          ? `${readyCount}/${NAV_AGENTS.length} 已就绪 · ${attentionCount} 项需处理`
          : `${readyCount}/${NAV_AGENTS.length} 已就绪`,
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
    h("div", { className: "setup-nav-title" }, "Agent 接入"),
    ...NAV_AGENTS.flatMap((entry) => {
      const meta = entry.id === "doubao" && installingCli
        ? { tone: "warn", text: "安装中" }
        : navStatusMeta(
            entry.id,
            setupOverview,
            resolvedDoubaoAuth,
            activeDoubaoMode,
            resolvedDoubaoCli,
            workbuddyStatus,
          );
      const subText =
        entry.id === "doubao"
          ? activeDoubaoMode === "cli"
            ? "本地 CLI 模式"
            : "云端网页模式"
          : entry.id === "workbuddy"
            ? activeWorkBuddyMode === "openapi"
              ? "开放平台 API"
              : "远程通道 · 飞书"
            : entry.sub;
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
              agentMark(entry.id),
              entry.name,
            ),
            h("span", { className: "setup-nav-sub" }, subText),
          ),
          h("span", { className: `setup-pill ${meta.tone}` }, meta.text),
        ),
      );
      return nodes;
    }),
    generalPane &&
      h("div", { className: "setup-nav-divider" }),
    generalPane &&
      h(
        "button",
        {
          type: "button",
          className: `setup-nav-item${installAgent === "general" ? " active" : ""}`,
          "data-dsh-part": "setup-general-tab",
          "aria-pressed": installAgent === "general",
          disabled: installBusy,
          onClick: () => onChangeAgent("general"),
        },
        h(
          "span",
          { className: "setup-nav-main" },
          h("span", { className: "setup-nav-name" }, agentMark("general"), "昵称与维护"),
          h("span", { className: "setup-nav-sub" }, "别名 · 历史清理"),
        ),
      ),
    h(
      "div",
      { className: "setup-nav-foot" },
      "共用本机私有凭证，已正常的项不会覆盖，修改前自动备份。",
    ),
  );

  function renderDoubaoDistributionSection() {
    return h(
      "div",
      { className: "setup-section", "data-dsh-part": "doubao-distribution" },
      h(
        "div",
        { className: "setup-section-head" },
        h(
          "span",
          { className: "setup-section-title" },
          "其他 Agent → 豆包",
        ),
        h(
          "span",
          { className: "muted small" },
          "为需要调用豆包的 Agent 安装通知技能",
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
            (row?.installed_optional_skills?.includes("doubao-notify") ??
              false) ||
            (recentInstalledSkills[entry.id]?.includes("doubao-notify") ??
              false);
          const detected = row ? Boolean(row.detected || row.configured) : true;
          const isBusyThis = doubaoDistributing === entry.id;
          return h(
            "div",
            {
              key: entry.id,
              className: "setup-dist-row",
              "data-dsh-part": "doubao-dist-row",
              "data-target-agent": entry.id,
            },
            h(
              "div",
              { className: "row" },
              agentMark(entry.id),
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
                      "data-dsh-part": "doubao-dist-btn",
                      "data-target-agent": entry.id,
                      disabled:
                        busy ||
                        installBusy ||
                        doubaoBusy ||
                        Boolean(doubaoDistributing),
                      onClick: () => onInstallDoubaoToAgent(entry.id),
                    },
                    isBusyThis ? "安装中…" : "补装",
                  ),
          );
        }),
      ),
    );
  }

  function renderDoubaoModeSwitchCard() {
    return h(
      "div",
      { className: "setup-card", "data-dsh-part": "doubao-mode-switch" },
      h(
        "div",
        { className: "setup-card-head" },
        h(
          "div",
          { className: "setup-card-heading" },
          h("strong", { className: "setup-card-title" }, "豆包接入方式"),
          h("span", { className: "muted small" }, "两种方式需分别登录，切换时保留原有登录状态。"),
        ),
        h(
          "span",
          { className: "setup-pill setup-mode-current" },
          activeDoubaoMode === "cli" ? "当前：本地 CLI 模式" : "当前：云端网页模式",
        ),
      ),
      h(
        "div",
        { className: "setup-mode-switch", role: "radiogroup", "aria-label": "豆包接入模式" },
        h(
          "button",
          {
            type: "button",
            role: "radio",
            "aria-checked": activeDoubaoMode === "web",
            "data-dsh-part": "doubao-mode-option",
            "data-doubao-mode": "web",
            className: `setup-mode-option${activeDoubaoMode === "web" ? " active" : ""}`,
            disabled: installBusy || doubaoModeBusy || doubaoBusy || installingCli,
            onClick: () => {
              if (activeDoubaoMode !== "web") onUpdateDoubaoMode?.({ mode: "web" });
            },
          },
          h("span", { className: "setup-mode-title" }, "云端网页模式"),
          h(
            "span",
            { className: "setup-mode-desc" },
            "免安装，适合轻量问答与信息检索。受网页端策略影响，连接稳定性可能有所波动。",
          ),
        ),
        h(
          "button",
          {
            type: "button",
            role: "radio",
            "aria-checked": activeDoubaoMode === "cli",
            "data-dsh-part": "doubao-mode-option",
            "data-doubao-mode": "cli",
            className: `setup-mode-option${activeDoubaoMode === "cli" ? " active" : ""}`,
            disabled: installBusy || doubaoModeBusy || doubaoBusy || installingCli,
            onClick: () => {
              if (activeDoubaoMode !== "cli") onUpdateDoubaoMode?.({ mode: "cli" });
            },
          },
          h("span", { className: "setup-mode-title" }, "本地 CLI 模式",
            h("span", { className: "setup-recommended" }, "推荐"),
          ),
          h(
            "span",
            { className: "setup-mode-desc" },
            "基于豆包官方 CLI，支持本地工作目录、技能调用与会话订阅，更适合长期使用和多 Agent 接力。",
          ),
        ),
      ),
    );
  }

  function renderDoubaoCliPane() {
    const cli = resolvedDoubaoCli;
    const cliInstalled = cli?.installed === true;
    const failed = cliProgress?.stage === "failed" && !cli?.version;
    const statusLabel = installingCli ? "安装中"
      : cliInstalled ? (cli?.version ? `已安装 v${cli.version}` : "版本未确认")
      : failed ? "安装未完成" : cli ? "未安装" : "检测中";
    const statusTone = installingCli ? "warn" : cliInstalled && cli?.version ? "ok" : failed ? "bad" : "idle";
    const step = cliProgress?.stage === "checking" ? 1 : cliProgress?.stage === "installing" ? 2 : 3;
    const percent = cliProgress?.downloadPercent;
    const steps = ["检查安装环境", percent === 100 ? "下载完成，正在安装" : "下载并安装", "验证 CLI 版本"];
    const cliState = cli?.state ?? "unavailable";
    const cliTone = navStatusMeta(
      "doubao",
      setupOverview,
      resolvedDoubaoAuth,
      "cli",
      cli,
    ).tone;
    const installCmd = cli?.install_command ?? "npm i -g @bytedance/doubao-cli";
    const loginCmd = cli?.login_command ?? "doubao login";
    const skillsPath = cli?.skills_dir ?? "~/.agents/skills";
    const installedSet = new Set(setupReport?.installed_optional_skills ?? []);
    const cliCatalog = notifyCatalog.filter((entry) => entry.name !== "doubao-notify");
    const pendingItems = (setupReport?.items ?? []).filter(
      (i) => i.status !== "ok" && !["doubao_cli", "doubao_cli_auth"].includes(i.key),
    );
    const currentModel =
      doubaoModeConfig?.cli_model ?? setupOverview?.doubao?.cli_model ?? null;
    const currentPerm: DoubaoCliPermissionMode =
      doubaoModeConfig?.cli_permission_mode ??
      setupOverview?.doubao?.cli_permission_mode ??
      "ask_always";

    return h(
      "div",
      { className: "setup-pane" },
      h(
        "div",
        { className: "setup-scroll" },
        renderDoubaoModeSwitchCard(),
        h(
          "div",
          { className: "setup-card setup-cli-status", "data-dsh-part": "doubao-cli-status" },
          h(
            "div",
            { className: "setup-card-head" },
            h(
              "div",
              { className: "row" },
              h("strong", { className: "setup-card-title" }, "1. 安装豆包 CLI"),
              h("span", { className: `setup-pill ${statusTone}` }, statusLabel),
            ),
            !cliInstalled && !installingCli && cli && onInstallDoubaoCli &&
              h("button", {
                type: "button",
                className: "primary",
                disabled: busy || installBusy || doubaoModeBusy || doubaoBusy || !setupReport?.doubao_cli,
                onClick: onInstallDoubaoCli,
              }, failed ? "重试安装" : "下载安装 CLI"),
          ),
          installingCli
            ? h("div", { className: "setup-install-progress", "data-dsh-part": "doubao-install-progress" },
                h("div", { className: "row" },
                  h("span", { role: "status" }, `${step}/3 · ${steps[step - 1]}…`),
                  h("span", { className: "muted" },
                    percent !== undefined && `已下载 ${percent}% · `,
                    `已用时 ${cliProgress.elapsed} 秒`,
                  ),
                ),
                h("progress", {
                  className: "setup-install-track",
                  "aria-label": percent === undefined ? steps[step - 1] : "豆包 CLI 下载进度",
                  max: 100,
                  value: percent,
                }),
              )
            : cliInstalled && !failed
              ? h("p", { className: "muted small" },
                  cli?.version ? `已检测到豆包 CLI${cli.command ? ` · ${cli.command}` : ""}` : cli?.message,
                )
              : cli && h("div", { className: "setup-install-help" },
                  h("p", { className: "muted small" },
                    "通过 npm 全局安装豆包官方 CLI，安装后自动检测。需 ",
                    h("a", { href: "https://nodejs.org/zh-cn/download", target: "_blank", rel: "noopener noreferrer" }, "Node.js 18 或更高版本"),
                    "。",
                  ),
                  failed && h("p", { role: "alert", className: "error small" }, cliProgress.message),
                  h("details", { open: failed || undefined },
                    h("summary", { className: "muted small" }, "在终端手动安装"),
                    h("div", { className: "setup-cmd-row" },
                      h("code", { className: "setup-cmd-code" }, installCmd),
                      h("button", { type: "button", className: "small", onClick: () => copyCommand(installCmd) }, "复制安装命令"),
                    ),
                    h("p", { className: "muted small" }, "在终端执行命令，安装完成后点击「重新检测」。"),
                  ),
                ),
        ),
        h(
          "div",
          { className: "setup-card", "data-dsh-part": "doubao-cli-auth" },
          h(
            "div",
            { className: "setup-card-head" },
            h(
              "div",
              { className: "row" },
              h("strong", { className: "setup-card-title" }, "2. 扫码登录"),
              h(
                "span",
                { className: `setup-pill ${cliInstalled && !installingCli ? cliTone : "idle"}` },
                !cliInstalled || installingCli
                  ? "待安装"
                  : cliState === "connected"
                    ? "已登录"
                    : cliState === "expired"
                      ? "登录已失效"
                      : cliState === "signed_out"
                        ? "未扫码登录"
                        : "检测异常",
              ),
            ),
            cliInstalled && h(
              "button",
              {
                type: "button",
                className: "small",
                disabled: installingCli || installBusy || doubaoBusy,
                onClick: () => onRunSetup("setup_check"),
              },
              "重新检测",
            ),
          ),
          !cliInstalled || installingCli
            ? h(
                "p",
                { className: "muted small" },
                "安装完成后，在终端打开二维码，用豆包 App 扫码登录。",
              )
            : cliState === "connected"
              ? h(
                  "div",
                  null,
                  h(
                    "p",
                    { className: "good small" },
                    cli?.user_id
                      ? `已通过豆包 CLI 登录验证 · 用户 ID：${cli.user_id}${cli.device_id ? ` · 设备 ID：${cli.device_id}` : ""}`
                      : cli?.message ?? "豆包 CLI 已登录",
                  ),
                  h(
                    "p",
                    { className: "muted small" },
                    "如需切换账号，请在终端依次运行 doubao logout 与 doubao login，完成后点击「重新检测」。",
                  ),
                )
              : h(
                  "div",
                  { className: "setup-section" },
                  h(
                    "p",
                    { className: "warn small" },
                    cliState === "expired"
                      ? "登录已过期，请重新扫码。"
                      : "请用豆包 App 扫描终端中的二维码，登录后点击「重新检测」。",
                  ),
                  h(
                    "div",
                    { className: "setup-cmd-row" },
                    h("code", { className: "setup-cmd-code" }, loginCmd),
                    onLaunchDoubaoCliLogin &&
                      h(
                        "button",
                        {
                          type: "button",
                          className: "primary small",
                          disabled: installingCli || installBusy || doubaoBusy,
                          onClick: onLaunchDoubaoCliLogin,
                        },
                        doubaoBusy ? "正在启动…" : "在终端打开扫码登录",
                      ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "small",
                        onClick: () => copyCommand(loginCmd),
                      },
                      "复制命令",
                    ),
                  ),
                  h(
                    "p",
                    { className: "muted small" },
                    "若终端二维码排版变形，可运行 doubao login --qr=small 或 doubao login --qr=png 生成二维码图片；扫码完成后点击右上角「重新检测」。",
                  ),
                ),
          doubaoError &&
            h("p", { className: "error small", role: "alert" }, doubaoError),
        ),
        h(
          "div",
          { className: "setup-card", "data-dsh-part": "doubao-cli-defaults" },
          h(
            "div",
            { className: "setup-card-head" },
            h("strong", { className: "setup-card-title" }, "3. 默认模型与权限策略（可选）"),
          ),
          h(
            "div",
            { className: "setup-cli-grid" },
            h(
              "label",
              { className: "small" },
              "默认模型",
              h(
                "select",
                {
                  "aria-label": "豆包 CLI 默认模型",
                  value: currentModel ?? "Auto",
                  disabled: installingCli || doubaoModeBusy || installBusy,
                  onChange: (e: any) =>
                    onUpdateDoubaoMode?.({
                      cli_model: e.target.value === "Auto" ? null : e.target.value,
                    }),
                },
                ...DOUBAO_CLI_MODELS.map((m) =>
                  h("option", { key: m, value: m }, m === "Auto" ? "Auto（默认）" : m),
                ),
                currentModel &&
                  !DOUBAO_CLI_MODELS.includes(currentModel) &&
                  h("option", { key: currentModel, value: currentModel }, currentModel),
              ),
            ),
            h(
              "label",
              { className: "small" },
              "无头执行权限策略",
              h(
                "select",
                {
                  "aria-label": "豆包 CLI 权限策略",
                  value: currentPerm,
                  disabled: installingCli || doubaoModeBusy || installBusy,
                  onChange: (e: any) =>
                    onUpdateDoubaoMode?.({
                      cli_permission_mode: e.target.value as DoubaoCliPermissionMode,
                    }),
                },
                ...DOUBAO_CLI_PERMISSIONS.map((opt) =>
                  h("option", { key: opt.value, value: opt.value }, opt.label),
                ),
              ),
            ),
          ),
          h(
            "p",
            { className: "muted small" },
            "默认使用安全沙箱。仅在信任工作目录和接力来源时放宽权限。",
          ),
        ),
        cliCatalog.length > 0 &&
          h(
            "div",
            { className: "setup-section", "data-dsh-part": "setup-skill-grid" },
            h(
              "div",
              { className: "setup-section-head" },
              h(
                "span",
                { className: "setup-section-title" },
                `4. 豆包 CLI 技能安装（写入 ${skillsPath}）`,
              ),
              h(
                "span",
                { className: "muted small" },
                "默认必装 dsh-notify 与 create-agent-notify",
              ),
            ),
            h(
              "div",
              { className: "setup-skill-grid" },
              ...cliCatalog.map((entry) => {
                const { name, label, available, reason, target_agent } = entry;
                const checked = optionalSkills.includes(name);
                const alreadyInstalled = installedSet.has(name);
                const detected = isTargetDetected(setupOverview, target_agent);
                const badge = alreadyInstalled
                  ? { tone: "ok", text: "已安装" }
                  : !available
                    ? { tone: "idle", text: reason ?? "暂不可用" }
                    : setupOverview
                      ? detected
                        ? { tone: "ok", text: "本机已检测到" }
                        : { tone: "idle", text: "本机未检测到" }
                      : null;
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
                      disabled: installingCli || installBusy || !available,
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
                  badge &&
                    h(
                      "div",
                      { className: "setup-skill-tags" },
                      h("span", { className: `setup-pill ${badge.tone}` }, badge.text),
                    ),
                );
              }),
            ),
          ),
        cliInstalled && pendingItems.length > 0 &&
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
                    `${SETUP_ITEM[item.key] ?? notifyCatalog.find((entry) => entry.name === item.key)?.label ?? item.key}：${itemStatusText(item)}`,
                  ),
                  h("div", { className: "muted" }, item.message),
                ),
              ),
            ),
          ),
        renderDoubaoDistributionSection(),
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
          h(
            "span",
            { className: "muted small" },
            cliInstalled ? "安装技能前会自动备份已有文件。" : "安装 CLI 后可按需添加接力技能。",
          ),
        ),
        h(
          "div",
          { className: "setup-actions-right" },
          h(
            "button",
            {
              type: "button",
              disabled: installingCli || installBusy || doubaoModeBusy,
              onClick: () => onRunSetup("setup_check"),
            },
            "重新检测",
          ),
          h(
            "button",
            {
              type: "button",
              className: "primary",
              disabled:
                busy ||
                installBusy ||
                doubaoModeBusy ||
                installingCli ||
                !cliInstalled,
              onClick: () => onRunSetup("setup_install"),
            },
            installBusy ? "正在处理…" : "安装 / 修复技能",
          ),
        ),
      ),
    );
  }

  function renderDoubaoPane() {
    if (activeDoubaoMode === "cli") {
      return renderDoubaoCliPane();
    }
    const auth = resolvedDoubaoAuth ?? {
      state: "signed_out",
      message: "正在读取豆包登录状态…",
    };
    const state = auth.state;
    const tone = navStatusMeta(
      "doubao",
      setupOverview,
      auth,
      "web",
      null,
    ).tone;
    return h(
      "div",
      { className: "setup-pane" },
      h(
        "div",
        { className: "setup-scroll" },
        renderDoubaoModeSwitchCard(),
        h(
          "div",
          { className: "setup-card" },
          h(
            "div",
            { className: "setup-card-head" },
            h(
              "div",
              { className: "row" },
              h("strong", { className: "setup-card-title" }, "豆包接入"),
              h(
                "span",
                { className: "setup-pill setup-mode-current" },
                "云端网页模式",
              ),
            ),
          ),
          h(
            "p",
            { className: "muted small" },
            "浏览器登录后即可使用豆包问答与信息检索，也可通过 doubao-notify 接收其他 Agent 的消息。",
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
              "登录状态",
            ),
            h(
              "span",
              { className: `setup-pill ${tone}` },
              DOUBAO_AUTH_LABEL[state] ?? state,
            ),
          ),
          h("p", { className: "muted small" }, auth.message),
          h(
            "p",
            { className: "muted small" },
            state === "signed_out"
              ? "点击右下角「登录豆包」，在独立浏览器中完成扫码或短信登录。凭证仅保存在本机。"
              : "登录态保存在本机私有文件，仅供当前 DSH 使用。",
          ),
          onDoubaoAction &&
            state === "logging_in" &&
            h(
              "div",
              { className: "row" },
              h(
                "button",
                {
                  type: "button",
                  disabled: installBusy || doubaoBusy,
                  onClick: () => onDoubaoAction("cancel"),
                },
                "取消登录",
              ),
              h(
                "span",
                { className: "warn small" },
                "等待独立浏览器完成扫码/短信登录…",
              ),
            ),
          doubaoError &&
            h("p", { className: "error small", role: "alert" }, doubaoError),
        ),
        renderDoubaoDistributionSection(),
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

  function renderWorkBuddySkillSection() {
    const skillsPath =
      setupReport?.workbuddy_skills_dir ??
      setupOverview?.workbuddy?.skills_dir ??
      "~/.workbuddy/skills";
    const installedSet = new Set(
      setupReport?.installed_optional_skills ??
        setupOverview?.workbuddy?.installed_skills ??
        [],
    );
    const wbCatalog = notifyCatalog.filter(
      (entry) => entry.name !== "workbuddy-notify",
    );
    const pendingItems = (setupReport?.items ?? []).filter(
      (i) => i.status !== "ok" && i.key !== "workbuddy_auth",
    );
    return [
      wbCatalog.length > 0 &&
        h(
          "div",
          {
            key: "wb-skill-grid",
            className: "setup-section",
            "data-dsh-part": "setup-skill-grid",
          },
          h(
            "div",
            { className: "setup-section-head" },
            h(
              "span",
              { className: "setup-section-title" },
              `WorkBuddy 技能安装（写入 ${skillsPath}）`,
            ),
            h(
              "span",
              { className: "muted small" },
              "默认必装 dsh-notify 与 create-agent-notify",
            ),
          ),
          h(
            "div",
            { className: "setup-skill-grid" },
            ...wbCatalog.map((entry) => {
              const { name, label, available, reason, target_agent } = entry;
              const checked = optionalSkills.includes(name);
              const alreadyInstalled = installedSet.has(name);
              const detected = isTargetDetected(setupOverview, target_agent);
              const badge = alreadyInstalled
                ? { tone: "ok", text: "已安装" }
                : !available
                  ? { tone: "idle", text: reason ?? "暂不可用" }
                  : setupOverview
                    ? detected
                      ? {
                          tone: "ok",
                          text:
                            target_agent === "doubao"
                              ? "豆包已登录"
                              : "本机已检测到",
                        }
                      : {
                          tone: "idle",
                          text:
                            target_agent === "doubao"
                              ? "豆包未登录"
                              : "本机未检测到",
                        }
                    : null;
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
                    disabled: installBusy || workbuddyBusy || !available,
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
                badge &&
                  h(
                    "div",
                    { className: "setup-skill-tags" },
                    h("span", { className: `setup-pill ${badge.tone}` }, badge.text),
                  ),
              );
            }),
          ),
        ),
      pendingItems.length > 0 &&
        h(
          "div",
          {
            key: "wb-pending-items",
            className: "setup-card",
            "data-dsh-part": "setup-pending-items",
          },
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
                  `${SETUP_ITEM[item.key] ?? notifyCatalog.find((entry) => entry.name === item.key)?.label ?? item.key}：${itemStatusText(item)}`,
                ),
                h("div", { className: "muted" }, item.message),
              ),
            ),
          ),
        ),
    ];
  }

  function renderWorkBuddyDistributionSection() {
    return h(
      "div",
      { className: "setup-section", "data-dsh-part": "workbuddy-distribution" },
      h(
        "div",
        { className: "setup-section-head" },
        h(
          "span",
          { className: "setup-section-title" },
          "其他 Agent → WorkBuddy",
        ),
        h(
          "span",
          { className: "muted small" },
          "为需要调用 WorkBuddy 本地助理的 Agent 安装通知技能",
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
            (row?.installed_optional_skills?.includes("workbuddy-notify") ??
              false) ||
            (recentInstalledSkills[entry.id]?.includes("workbuddy-notify") ??
              false);
          const detected = row ? Boolean(row.detected || row.configured) : true;
          const isBusyThis = workbuddyDistributing === entry.id;
          return h(
            "div",
            {
              key: entry.id,
              className: "setup-dist-row",
              "data-dsh-part": "workbuddy-dist-row",
              "data-target-agent": entry.id,
            },
            h(
              "div",
              { className: "row" },
              agentMark(entry.id),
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
              : onInstallWorkBuddyToAgent &&
                  h(
                    "button",
                    {
                      type: "button",
                      "data-dsh-part": "workbuddy-dist-btn",
                      "data-target-agent": entry.id,
                      disabled:
                        busy ||
                        installBusy ||
                        workbuddyBusy ||
                        Boolean(workbuddyDistributing),
                      onClick: () => onInstallWorkBuddyToAgent(entry.id),
                    },
                    isBusyThis ? "安装中…" : "补装",
                  ),
          );
        }),
      ),
    );
  }

  function renderWorkBuddyModeSwitchCard() {
    return h(
      "div",
      { className: "setup-card", "data-dsh-part": "workbuddy-mode-switch" },
      h(
        "div",
        { className: "setup-card-head" },
        h(
          "div",
          { className: "setup-card-heading" },
          h(
            "div",
            { className: "row" },
            agentMark("workbuddy"),
            h("strong", { className: "setup-card-title" }, "WorkBuddy 接入方式"),
          ),
          h(
            "span",
            { className: "muted small" },
            "两种方式独立保存，切换互不影响。",
          ),
        ),
        h(
          "span",
          { className: "setup-pill setup-mode-current" },
          activeWorkBuddyMode === "openapi"
            ? "当前：手动配置 API"
            : "当前：复用远程通道",
        ),
      ),
      h(
        "div",
        {
          className: "setup-mode-switch",
          role: "radiogroup",
          "aria-label": "WorkBuddy 接入模式",
        },
        h(
          "button",
          {
            type: "button",
            role: "radio",
            "aria-checked": activeWorkBuddyMode === "remote-channel",
            "data-dsh-part": "workbuddy-mode-option",
            "data-workbuddy-mode": "remote-channel",
            className: `setup-mode-option${activeWorkBuddyMode === "remote-channel" ? " active" : ""}`,
            disabled: installBusy || workbuddyBusy || workbuddyTesting,
            onClick: () => {
              if (activeWorkBuddyMode !== "remote-channel")
                onSetWorkBuddyMode?.("remote-channel");
            },
          },
          h(
            "span",
            { className: "setup-mode-title" },
            "复用已打通的远程通道",
            h("span", { className: "setup-recommended" }, "推荐"),
          ),
          h(
            "span",
            { className: "setup-mode-desc" },
            "自动发现 WorkBuddy 桌面端已接通的远程通道（当前支持飞书），免填应用凭据。",
          ),
        ),
        h(
          "button",
          {
            type: "button",
            role: "radio",
            "aria-checked": activeWorkBuddyMode === "openapi",
            "data-dsh-part": "workbuddy-mode-option",
            "data-workbuddy-mode": "openapi",
            className: `setup-mode-option${activeWorkBuddyMode === "openapi" ? " active" : ""}`,
            disabled: installBusy || workbuddyBusy || workbuddyTesting,
            onClick: () => {
              if (activeWorkBuddyMode !== "openapi")
                onSetWorkBuddyMode?.("openapi");
            },
          },
          h("span", { className: "setup-mode-title" }, "手动输入配置（开放平台 API）"),
          h(
            "span",
            { className: "setup-mode-desc" },
            "填写 open.workbuddy.cn 应用凭据，经 OAuth 2.1 授权调用本地助理 API。",
          ),
        ),
      ),
    );
  }

  function renderWorkBuddyRemotePane(wb: WorkBuddyStatusView) {
    const remote = wb.remote;
    const remoteState = remote?.state ?? null;
    const remoteReady = remote?.ready === true;
    const statusTone = remoteReady
      ? "ok"
      : remoteState === "channel_not_configured" || !remoteState
        ? "idle"
        : "warn";
    const statusLabel = remoteState
      ? (WORKBUDDY_REMOTE_STATE_LABEL[remoteState] ?? remoteState)
      : "待检测";
    const channelRow = remote?.workbuddy_channel.enabled
      ? `已启用 · ${remote.channel_label}${remote.workbuddy_channel.app_id ? `（${remote.workbuddy_channel.app_id}）` : ""}`
      : remote?.workbuddy_channel.found
        ? `${remote.channel_label}通道已配置但未启用`
        : "未检测到已启用的飞书通道";
    const cliRow = !remote
      ? "等待检测"
      : !remote.cli_tool.installed
        ? "未安装 lark-cli"
        : remote.cli_tool.logged_in
          ? `已登录${remote.cli_tool.user_name ? ` · ${remote.cli_tool.user_name}` : ""}`
          : "未登录或登录已过期";
    const targetRow = !remote
      ? "等待检测"
      : remote.target.chat_id
        ? `${remote.target.bot_name ?? "WorkBuddy 助理"} · ${remote.target.chat_id}`
        : remote.target.bot_name
          ? `已识别 ${remote.target.bot_name}，尚未找到单聊会话`
          : "尚未定位单聊会话";
    const needLoginCmd =
      remote &&
      (!remote.cli_tool.installed || !remote.cli_tool.logged_in);

    return h(
      "div",
      { className: "setup-pane" },
      h(
        "div",
        { className: "setup-scroll" },
        renderWorkBuddyModeSwitchCard(),
        h(
          "div",
          {
            className: "setup-card",
            "data-dsh-part": "workbuddy-remote-status",
          },
          h(
            "div",
            { className: "setup-card-head" },
            h("strong", { className: "setup-card-title" }, "远程通道自动检测"),
            h("span", { className: `setup-pill ${statusTone}` }, statusLabel),
          ),
          h(
            "p",
            { className: "muted small" },
            "请先在 WorkBuddy 桌面端「助理 → 远程通道」接通远程通道（当前支持飞书，后续可扩展钉钉等）。",
          ),
          h(
            "div",
            { className: "setup-check-row" },
            h("span", {
              className: `setup-dot ${remote?.workbuddy_channel.enabled ? "ok" : "idle"}`,
              style: { marginTop: "6px" },
            }),
            h(
              "div",
              null,
              h("strong", { className: "small" }, "WorkBuddy 远程通道"),
              h("div", { className: "muted small" }, channelRow),
            ),
          ),
          h(
            "div",
            { className: "setup-check-row" },
            h("span", {
              className: `setup-dot ${remote?.cli_tool.logged_in ? "ok" : remote ? "warn" : "idle"}`,
              style: { marginTop: "6px" },
            }),
            h(
              "div",
              null,
              h("strong", { className: "small" }, "本机通道工具（lark-cli）"),
              h("div", { className: "muted small" }, cliRow),
            ),
          ),
          h(
            "div",
            { className: "setup-check-row" },
            h("span", {
              className: `setup-dot ${remote?.target.chat_id ? "ok" : remote ? "warn" : "idle"}`,
              style: { marginTop: "6px" },
            }),
            h(
              "div",
              null,
              h("strong", { className: "small" }, "目标单聊会话"),
              h("div", { className: "muted small" }, targetRow),
            ),
          ),
          needLoginCmd &&
            h(
              "div",
              { className: "setup-cmd-row" },
              h(
                "code",
                { className: "setup-cmd-code" },
                remote.cli_tool.login_command,
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "small",
                  onClick: () => copyCommand(remote.cli_tool.login_command),
                },
                "复制登录命令",
              ),
            ),
          wb.last_test &&
            h(
              "p",
              {
                className: `${wb.last_test.ok ? "good" : "error"} small`,
                role: wb.last_test.ok ? "status" : "alert",
                "data-dsh-part": "workbuddy-last-test",
              },
              wb.last_test.reply_preview
                ? `${wb.last_test.message} · 回复：${wb.last_test.reply_preview}`
                : wb.last_test.message,
            ),
          workbuddyError &&
            h("p", { className: "error small", role: "alert" }, workbuddyError),
        ),
        ...renderWorkBuddySkillSection(),
        renderWorkBuddyDistributionSection(),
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
          h(
            "span",
            { className: "muted small" },
            "安装技能前会自动备份已有文件。",
          ),
        ),
        h(
          "div",
          { className: "setup-actions-right" },
          onDiscoverWorkBuddy &&
            h(
              "button",
              {
                type: "button",
                disabled: installBusy || workbuddyBusy || workbuddyTesting,
                onClick: onDiscoverWorkBuddy,
              },
              workbuddyBusy ? "检测中…" : "重新检测",
            ),
          onTestWorkBuddyConnection &&
            h(
              "button",
              {
                type: "button",
                disabled:
                  installBusy ||
                  workbuddyBusy ||
                  workbuddyTesting ||
                  !remoteReady,
                onClick: onTestWorkBuddyConnection,
              },
              workbuddyTesting ? "测试中…" : "连通测试",
            ),
          h(
            "button",
            {
              type: "button",
              className: "primary",
              "data-dsh-part": "workbuddy-install-btn",
              disabled:
                busy ||
                installBusy ||
                workbuddyBusy ||
                workbuddyTesting ||
                Boolean(workbuddyDistributing),
              onClick: () => onRunSetup("setup_install"),
            },
            installBusy ? "安装中…" : "安装 / 修复",
          ),
        ),
      ),
    );
  }

  function renderWorkBuddyPane() {
    const wb: WorkBuddyStatusView = workbuddyStatus ?? {
      mode: activeWorkBuddyMode,
      state: setupOverview?.workbuddy?.state ?? "unconfigured",
      message:
        setupOverview?.workbuddy?.message ??
        (activeWorkBuddyMode === "remote-channel"
          ? "正在自动检测本机 WorkBuddy 远程通道…"
          : "尚未配置 WorkBuddy 开放平台应用凭据"),
      config: {
        configured: false,
        client_id: workbuddyDraft.client_id,
        has_client_secret: false,
        redirect_uri: workbuddyDraft.redirect_uri,
        api_base_url: workbuddyDraft.api_base_url,
      },
      scope: null,
      open_id: null,
      expires_at: null,
      has_refresh_token: false,
      online: setupOverview?.workbuddy?.online ?? null,
      authorize_url: null,
      callback_listening: false,
      checked_at: null,
      remote: null,
      last_test: null,
    };

    if (activeWorkBuddyMode === "remote-channel") {
      return renderWorkBuddyRemotePane(wb);
    }

    const state = wb.state;
    const tone = navStatusMeta(
      "workbuddy",
      setupOverview,
      resolvedDoubaoAuth,
      activeDoubaoMode,
      resolvedDoubaoCli,
      wb,
    ).tone;
    const isConfigured = wb.config.configured;
    const canAuthorize = isConfigured && state !== "authorizing";
    const canDisconnect = ["authorized", "expired", "offline", "unavailable"].includes(state);
    const canCheck = isConfigured && !["unconfigured", "unauthorized", "authorizing"].includes(state);

    return h(
      "div",
      { className: "setup-pane" },
      h(
        "div",
        { className: "setup-scroll" },
        renderWorkBuddyModeSwitchCard(),
        h(
          "div",
          {
            className: "setup-card",
            "data-dsh-part": "workbuddy-config-form",
          },
          h(
            "div",
            { className: "setup-card-head" },
            h(
              "strong",
              { className: "setup-card-title" },
              "1. 开放平台应用凭据",
            ),
            h(
              "span",
              { className: `setup-pill ${isConfigured ? "ok" : "idle"}` },
              isConfigured ? "已保存" : "未配置",
            ),
          ),
          h(
            "p",
            { className: "muted small" },
            "在 ",
            h(
              "a",
              {
                href: "https://open.workbuddy.cn",
                target: "_blank",
                rel: "noopener noreferrer",
              },
              "open.workbuddy.cn",
            ),
            " 申请应用并开启 ",
            h("code", null, "user.localassistant.readable user.localassistant.invokable"),
            "。",
          ),
          h(
            "div",
            { className: "setup-cli-grid" },
            h(
              "label",
              { className: "small" },
              "Client ID",
              h("input", {
                type: "text",
                "aria-label": "WorkBuddy Client ID",
                placeholder: "应用 client_id",
                value: workbuddyDraft.client_id,
                disabled: installBusy || workbuddyBusy,
                onChange: (e: any) =>
                  onUpdateWorkBuddyDraft?.({ client_id: e.target.value }),
              }),
            ),
            h(
              "label",
              { className: "small" },
              "Client Secret",
              h("input", {
                type: "password",
                "aria-label": "WorkBuddy Client Secret",
                autoComplete: "new-password",
                placeholder: wb.config.has_client_secret
                  ? "已保存（留空保持不变）"
                  : "应用 client_secret",
                value: workbuddyDraft.client_secret,
                disabled: installBusy || workbuddyBusy,
                onChange: (e: any) =>
                  onUpdateWorkBuddyDraft?.({ client_secret: e.target.value }),
              }),
            ),
          ),
          h(
            "label",
            { className: "small" },
            "Redirect URI",
            h("input", {
              type: "text",
              "aria-label": "WorkBuddy Redirect URI",
              placeholder: "http://127.0.0.1:18765/workbuddy/callback",
              value: workbuddyDraft.redirect_uri,
              disabled: installBusy || workbuddyBusy,
              onChange: (e: any) =>
                onUpdateWorkBuddyDraft?.({ redirect_uri: e.target.value }),
            }),
          ),
          h(
            "details",
            null,
            h("summary", { className: "muted small" }, "高级：API Base URL"),
            h(
              "label",
              { className: "small", style: { marginTop: "8px" } },
              "API Base URL",
              h("input", {
                type: "text",
                "aria-label": "WorkBuddy API Base URL",
                placeholder: "https://open.workbuddy.cn",
                value: workbuddyDraft.api_base_url,
                disabled: installBusy || workbuddyBusy,
                onChange: (e: any) =>
                  onUpdateWorkBuddyDraft?.({ api_base_url: e.target.value }),
              }),
            ),
          ),
          h(
            "div",
            { className: "row" },
            onSaveWorkBuddyConfig &&
              h(
                "button",
                {
                  type: "button",
                  className: "primary",
                  disabled:
                    installBusy ||
                    workbuddyBusy ||
                    !workbuddyDraft.client_id.trim() ||
                    !workbuddyDraft.redirect_uri.trim() ||
                    (!wb.config.has_client_secret &&
                      !workbuddyDraft.client_secret.trim()),
                  onClick: onSaveWorkBuddyConfig,
                },
                workbuddyBusy ? "保存中…" : "保存凭据",
              ),
            onResetWorkBuddyConfig &&
              h(
                "button",
                {
                  type: "button",
                  className: "danger-btn",
                  disabled: installBusy || workbuddyBusy || !isConfigured,
                  onClick: () => {
                    if (
                      window.confirm(
                        "重置 WorkBuddy 开放平台应用凭据并清除已保存的 OAuth 令牌？",
                      )
                    )
                      onResetWorkBuddyConfig();
                  },
                },
                "重置配置",
              ),
          ),
        ),
        h(
          "div",
          {
            className: "setup-card",
            "data-dsh-part": "workbuddy-auth-card",
          },
          h(
            "div",
            { className: "setup-card-head" },
            h(
              "strong",
              { className: "setup-card-title" },
              "2. OAuth 2.1 授权与连通性",
            ),
            h(
              "span",
              { className: `setup-pill ${tone}` },
              WORKBUDDY_STATE_LABEL[state] ?? state,
            ),
          ),
          h("p", { className: "muted small" }, wb.message),
          wb.open_id &&
            h(
              "p",
              { className: "muted small" },
              `账号：${wb.open_id}${wb.scope ? ` · ${wb.scope}` : ""}`,
            ),
          wb.authorize_url &&
            h(
              "div",
              { className: "setup-section", "data-dsh-part": "workbuddy-authorize-url" },
              h(
                "div",
                { className: "row" },
                h(
                  "a",
                  {
                    href: wb.authorize_url,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    className: "btn-star",
                    style: {
                      border: "1px solid var(--line)",
                      borderRadius: "7px",
                      padding: "0 12px",
                      color: "var(--key)",
                    },
                  },
                  "打开授权页 ↗",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "small",
                    onClick: () => copyCommand(wb.authorize_url!),
                  },
                  "复制链接",
                ),
                onWorkBuddyAction &&
                  h(
                    "button",
                    {
                      type: "button",
                      className: "small",
                      disabled: installBusy || workbuddyBusy,
                      onClick: () => onWorkBuddyAction("auth_cancel"),
                    },
                    "取消授权",
                  ),
              ),
            ),
          isConfigured &&
            (state === "authorizing" || state === "unauthorized" || state === "expired") &&
            h(
              "div",
              {
                className: "setup-section",
                "data-dsh-part": "workbuddy-manual-callback",
              },
              h(
                "label",
                { className: "small" },
                "手动完成授权回调",
                h("input", {
                  type: "text",
                  "aria-label": "WorkBuddy 回调 URL 或授权码",
                  placeholder: "粘贴完整回调 URL 或授权码",
                  value: workbuddyDraft.callback_input,
                  disabled: installBusy || workbuddyBusy,
                  onChange: (e: any) =>
                    onUpdateWorkBuddyDraft?.({ callback_input: e.target.value }),
                }),
              ),
              onCompleteWorkBuddyAuth &&
                h(
                  "div",
                  { className: "row" },
                  h(
                    "button",
                    {
                      type: "button",
                      disabled:
                        installBusy ||
                        workbuddyBusy ||
                        !workbuddyDraft.callback_input.trim(),
                      onClick: onCompleteWorkBuddyAuth,
                    },
                    workbuddyBusy ? "换取中…" : "手动完成授权回调",
                  ),
                ),
            ),
          workbuddyError &&
            h("p", { className: "error small", role: "alert" }, workbuddyError),
        ),
        ...renderWorkBuddySkillSection(),
        renderWorkBuddyDistributionSection(),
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
          onWorkBuddyAction &&
            h(
              "button",
              {
                type: "button",
                className: "danger-btn",
                disabled: installBusy || workbuddyBusy || !canDisconnect,
                onClick: () => {
                  if (
                    window.confirm(
                      "断开 WorkBuddy OAuth 授权并清除本机令牌？应用凭据会保留。",
                    )
                  )
                    onWorkBuddyAction("disconnect");
                },
              },
              "断开授权",
            ),
        ),
        h(
          "div",
          { className: "setup-actions-right" },
          onWorkBuddyAction &&
            h(
              "button",
              {
                type: "button",
                disabled: installBusy || workbuddyBusy || !canCheck,
                onClick: () => onWorkBuddyAction("check"),
              },
              workbuddyBusy ? "检测中…" : "检测连通性",
            ),
          onWorkBuddyAction &&
            h(
              "button",
              {
                type: "button",
                disabled: installBusy || workbuddyBusy || !canAuthorize,
                onClick: () => onWorkBuddyAction("auth_start"),
              },
              state === "authorizing"
                ? "等待授权…"
                : ["authorized", "expired", "offline"].includes(state)
                  ? "重新发起 OAuth 授权"
                  : "发起 OAuth 授权",
            ),
          h(
            "button",
            {
              type: "button",
              className: "primary",
              "data-dsh-part": "workbuddy-install-btn",
              disabled:
                busy ||
                installBusy ||
                workbuddyBusy ||
                Boolean(workbuddyDistributing),
              onClick: () => onRunSetup("setup_install"),
            },
            installBusy ? "安装中…" : "安装 / 修复",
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

    if (installAgent === "grok") {
      const authItem = setupReport?.items?.find((i) => i.key === "grok_auth");
      const authTone =
        authItem?.status === "ok"
          ? "ok"
          : authItem?.status === "missing" || authItem?.status === "outdated"
            ? "warn"
            : null;
      const authBadge =
        authItem?.status === "ok"
          ? "已登录"
          : authItem?.status === "outdated"
            ? "登录已过期"
            : authItem?.status === "missing"
              ? "待登录"
              : null;
      const needsLogin =
        authItem?.status === "missing" || authItem?.status === "outdated";
      return h(
        "div",
        {
          className: "setup-card",
          "data-dsh-part": "grok-headless-guide",
        },
        h(
          "div",
          { className: "setup-card-head" },
          h(
            "strong",
            { className: "setup-card-title" },
            "Grok 采用无头后台接入，自动防 TUI 并发写冲突",
          ),
          authTone &&
            authBadge &&
            h("span", { className: `setup-pill ${authTone}` }, authBadge),
        ),
        h(
          "p",
          { className: "muted small" },
          "完成本页「安装 / 修复」后，会将 dsh-notify、create-agent-notify 及勾选的接力 Skill 写入 ~/.grok/skills/。订阅进度只读 session_search.sqlite 与 chat_history.jsonl；消息续接经无头 grok -p 后台执行（保留本机权限策略，不自动开启 --always-approve），若目标会话正被活跃终端 TUI 持有会自动保护拦截。",
        ),
        needsLogin &&
          h(
            "div",
            { className: "setup-section", "data-dsh-part": "grok-login-guide" },
            h(
              "p",
              { className: "warn small" },
              authItem?.status === "outdated"
                ? "Grok 登录凭证已过期，请先在终端重新登录（或设置 XAI_API_KEY），完成后点击「检查安装状态」。未登录不影响先安装 Skill。"
                : "尚未检测到 Grok 登录凭证，请先在终端运行 grok login（或设置 XAI_API_KEY），完成后点击「检查安装状态」。未登录不影响先安装 Skill。",
            ),
            h(
              "div",
              { className: "setup-cmd-row" },
              h("code", { className: "setup-cmd-code" }, "grok login"),
              h(
                "button",
                {
                  type: "button",
                  className: "small",
                  onClick: () => copyCommand("grok login"),
                },
                "复制登录命令",
              ),
            ),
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

  function itemStatusText(item: { key: string; status: string }): string {
    if (item.key === "grok_auth") {
      if (item.status === "missing") return "未登录";
      if (item.status === "outdated") return "登录已过期";
      if (item.status === "ok") return "已登录";
    }
    return SETUP_LABEL[item.status] ?? item.status;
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
                  { className: "setup-agent-title" },
                  agentDisplayName(installAgent),
                ),
                setupReport.version && h("span", { className: "muted small" }, setupReport.version),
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
                const showWorkBuddyJump =
                  checked &&
                  name === "workbuddy-notify" &&
                  !workbuddyReady;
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
                  badge = { tone: "ok", text: "支持跨会话" };
                } else if (setupOverview) {
                  if (detected) {
                    badge = {
                      tone: "ok",
                      text:
                        target_agent === "doubao"
                          ? "豆包已登录"
                          : target_agent === "workbuddy"
                            ? "WorkBuddy 已授权"
                            : "本机已检测到",
                    };
                  } else {
                    badge = {
                      tone: "idle",
                      text:
                        target_agent === "doubao"
                          ? "豆包未登录"
                          : target_agent === "workbuddy"
                            ? "WorkBuddy 未授权"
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
                  (badge || showDoubaoJump || showWorkBuddyJump || showAgyJump) &&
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
                      showWorkBuddyJump &&
                        h(
                          "button",
                          {
                            type: "button",
                            className: "setup-jump",
                            onClick: () => onChangeAgent("workbuddy"),
                          },
                          "WorkBuddy 未授权 · 去配置 ↗",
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
                    `${SETUP_ITEM[item.key] ?? notifyCatalog.find((entry) => entry.name === item.key)?.label ?? item.key}：${itemStatusText(item)}`,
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
                  : installAgent === "grok"
                    ? "为 Grok 一次配好无头接入：通知 Skill 与 create-agent-notify 默认必装，写入 ~/.grok/skills（或 $GROK_HOME/skills）。订阅只读本地会话记录，消息续接与后台新建经无头 grok CLI 执行，不需要 channel 或 Sidecar；如尚未登录请在终端运行 grok login（或配置 XAI_API_KEY）。"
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
                  `${SETUP_ITEM[item.key] ?? notifyCatalog.find((entry) => entry.name === item.key)?.label ?? item.key}：${itemStatusText(item)} · ${item.message}`,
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

  const activePane =
    installAgent === "general" && generalPane
      ? generalPane
      : installAgent === "doubao"
        ? renderDoubaoPane()
        : installAgent === "workbuddy"
          ? renderWorkBuddyPane()
          : renderLocalAgentPane();

  if (inline) {
    return h(
      "div",
      { className: "setup-inline-wrap", "data-dsh-part": "setup-inline" },
      h("div", { className: "setup-shell" }, navRail, activePane),
    );
  }

  return h(
    Drawer,
    {
      title: "Conch 海螺 → 配置",
      className: "drawer drawer-wide",
      headerExtra,
      onClose,
    },
    h("div", { className: "setup-shell" }, navRail, activePane),
  );
}
