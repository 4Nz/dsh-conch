import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Agent } from "../../storage/types.js";
import { createResolvedRunner } from "../../adapters/claude/runner.js";
import {
  AGY_SIDECAR_DISPLAY_NAME,
  resolveAgyCommand,
  resolveAgySkillsDir,
} from "../../adapters/agy/paths.js";
import {
  resolveHermesCommand,
  resolveHermesSkillsDir,
} from "../../adapters/hermes/paths.js";
import {
  resolveGrokCommand,
  resolveGrokSkillsDir,
} from "../../adapters/grok/paths.js";
import {
  resolveDoubaoCliCommand,
  resolveDoubaoSkillsDir,
} from "../../adapters/doubao/cli-paths.js";
import { resolveWorkBuddySkillsDir } from "../../adapters/workbuddy/paths.js";
import {
  createDoubaoModeStore,
  type DoubaoModeConfig,
  type DoubaoModePatch,
} from "../../adapters/doubao/config.js";
import { parseWorkBuddyMode } from "../../providers/workbuddy/index.js";
import { INSTRUCTIONS } from "../../channel/server.js";
import { PLUGIN_VERSION } from "../../version.js";
import { createNpmCodexInstaller } from "../codex-cli-setup.js";
import { needsElectronRunAsNode, resolveNodeExecutable } from "../node-runtime.js";
import { createAgySetupProvider } from "./agy.js";
import { createClaudeSetupProvider } from "./claude.js";
import { createCodexSetupProvider } from "./codex.js";
import {
  createDoubaoCliSetupProvider,
  doubaoCliStatusToAccessView,
} from "./doubao-cli.js";
import { createDoubaoCliInstaller } from "./doubao-installer.js";
import { createGrokSetupProvider } from "./grok.js";
import { createHermesSetupProvider } from "./hermes.js";
import { createWorkBuddySetupProvider } from "./workbuddy.js";
import { createSetupCommon } from "./common.js";
import { agySidecarConfigText, aliasesRuleText, ruleText, shellBlock } from "./templates.js";
import {
  ALL_AGENTS,
  CONFIGURED_ITEM_KEYS,
  CREATOR_SKILL,
  NOTIFICATION_SKILL,
  SETUP_VERSION,
  type DetectedAgentStatus,
  type ItemStatus,
  type ProbeState,
  type SetupAgentOverview,
  type SetupDoubaoCliLoginResult,
  type SetupDoubaoCliStatus,
  type SetupDoubaoOverview,
  type SetupItem,
  type SetupOverview,
  type SetupReport,
  type SetupServiceOptions,
  type SetupVersionState,
  type SetupWorkBuddyOverview,
  type WorkBuddySetupAction,
} from "./types.js";

export {
  NOTIFICATION_SKILL,
  SETUP_VERSION,
  agySidecarConfigText,
  aliasesRuleText,
  ruleText,
  shellBlock,
  type DetectedAgentStatus,
  type ItemStatus,
  type ProbeState,
  type SetupAgentOverview,
  type SetupDoubaoCliLoginResult,
  type SetupDoubaoCliStatus,
  type SetupDoubaoOverview,
  type SetupItem,
  type SetupOverview,
  type SetupReport,
  type SetupServiceOptions,
  type SetupWorkBuddyOverview,
  type WorkBuddySetupAction,
};

export function createSetupService({
  run,
  channel,
  listAgents,
  channelCredentials,
  notificationCredentials,
  codexRunner,
  codexInstaller,
  allowStandardNpmFallback = false,
  onCodexPrefix,
  probePowerShell,
  agyRunner,
  hermesRunner,
  grokRunner,
  doubaoCliRunner,
  doubaoModeStore,
  launchDoubaoCliLogin,
  agyBridge,
  agyBridgeCredentials,
  pushServerStatus,
  doubaoStatus,
  workbuddyAccess,
  supportedNotifyAgents = () => ["claude", "codex", "agy", "hermes", "grok", "doubao", "workbuddy"],
  agentAliases,
  homeDir = homedir(),
  env = process.env,
  platform = process.platform,
  existsFile,
  nodePath,
  channelEntry = fileURLToPath(new URL("../../channel/main.js", import.meta.url)),
  agySidecarEntry = fileURLToPath(
    new URL("../../agy-bridge/main.js", import.meta.url),
  ),
  skillsDir = fileURLToPath(new URL("../../../skills", import.meta.url)),
  stateFile,
  pluginVersion = PLUGIN_VERSION,
  now = Date.now,
  log = () => {},
}: SetupServiceOptions) {
  const resolvedNodePath =
    nodePath ?? resolveNodeExecutable({ env, platform, existsFile });
  const electronRunAsNode = needsElectronRunAsNode(resolvedNodePath, {
    env,
    platform,
  });
  const resolvedCodexInstaller =
    codexInstaller ??
    createNpmCodexInstaller({
      env,
      platform,
      nodePath: resolvedNodePath,
      existsFile,
      includeStandardFallbacks: allowStandardNpmFallback,
      log,
    });
  const claudeDir = env.CLAUDE_CONFIG_DIR ?? join(homeDir, ".claude");
  const agySkills = resolveAgySkillsDir({ env, homeDir, platform });
  const hermesSkills = resolveHermesSkillsDir({
    env,
    homeDir,
    platform,
    existsFile,
  });
  const grokSkills = resolveGrokSkillsDir({
    env,
    homeDir,
    platform,
    existsFile,
  });
  const doubaoSkills = resolveDoubaoSkillsDir({ env, homeDir, platform });
  const workbuddySkills = resolveWorkBuddySkillsDir({ env, homeDir, platform });
  const resolvedDoubaoModeStore =
    doubaoModeStore ?? createDoubaoModeStore(null);
  const relayPort = Number(env.DSH_AGENT_RELAY_PORT ?? 37421);
  // 未注入独立 agy 桥接凭证服务时回退复用 channelCredentials，保持旧单测零配置兼容。
  const bridgeCreds = agyBridgeCredentials ?? channelCredentials;
  const resolvedAgyRunner =
    agyRunner ??
    createResolvedRunner((args) => {
      const cmd = resolveAgyCommand({
        cliArgs: args,
        env,
        homeDir,
        platform,
        nodePath: resolvedNodePath,
        existsFile,
      });
      return { command: cmd.command, args: cmd.args };
    });
  const resolvedHermesRunner =
    hermesRunner ??
    createResolvedRunner((args) => {
      const cmd = resolveHermesCommand({
        cliArgs: args,
        env,
        homeDir,
        platform,
        nodePath: resolvedNodePath,
        existsFile,
      });
      return { command: cmd.command, args: cmd.args };
    });
  const resolvedGrokRunner =
    grokRunner ??
    createResolvedRunner((args) => {
      const cmd = resolveGrokCommand({
        cliArgs: args,
        env,
        homeDir,
        platform,
        nodePath: resolvedNodePath,
        existsFile,
      });
      return { command: cmd.command, args: cmd.args };
    });
  const resolvedDoubaoCliRunner =
    doubaoCliRunner ??
    createResolvedRunner((args) => {
      const cmd = resolveDoubaoCliCommand({
        cliArgs: args,
        env,
        homeDir,
        platform,
        nodePath: resolvedNodePath,
        existsFile,
      });
      return { command: cmd.command, args: cmd.args };
    });

  const skillTarget: Partial<Record<Agent, string>> = {
    claude: join(claudeDir, "skills", NOTIFICATION_SKILL, "SKILL.md"),
    codex: join(
      env.CODEX_HOME ?? join(homeDir, ".codex"),
      "skills",
      NOTIFICATION_SKILL,
      "SKILL.md",
    ),
    agy: join(agySkills, NOTIFICATION_SKILL, "SKILL.md"),
    hermes: join(hermesSkills, NOTIFICATION_SKILL, "SKILL.md"),
    grok: join(grokSkills, NOTIFICATION_SKILL, "SKILL.md"),
    doubao: join(doubaoSkills, NOTIFICATION_SKILL, "SKILL.md"),
    workbuddy: join(workbuddySkills, NOTIFICATION_SKILL, "SKILL.md"),
  };

  const common = createSetupCommon({
    platform,
    skillsDir,
    skillTarget,
    notificationCredentials,
    pushServerStatus,
    supportedNotifyAgents,
    stateFile,
    now,
  });

  const claudeProvider = createClaudeSetupProvider({
    common,
    run,
    channel,
    listAgents,
    channelCredentials,
    homeDir,
    env,
    resolvedNodePath,
    electronRunAsNode,
    channelEntry,
    agentAliases,
    now,
    log,
  });

  const codexProvider = createCodexSetupProvider({
    common,
    codexRunner,
    codexInstaller: resolvedCodexInstaller,
    onCodexPrefix,
    probePowerShell,
    homeDir,
    env,
    platform,
    existsFile,
    now,
    log,
  });

  const agyProvider = createAgySetupProvider({
    common,
    agyRunner: resolvedAgyRunner,
    agyBridge,
    bridgeCreds,
    homeDir,
    env,
    platform,
    existsFile,
    resolvedNodePath,
    electronRunAsNode,
    agySidecarEntry,
    relayPort,
    log,
  });

  const hermesProvider = createHermesSetupProvider({
    common,
    hermesRunner: resolvedHermesRunner,
    homeDir,
    env,
    platform,
    existsFile,
    log,
  });

  const grokProvider = createGrokSetupProvider({
    common,
    grokRunner: resolvedGrokRunner,
    homeDir,
    env,
    platform,
    existsFile,
    log,
  });

  const doubaoCliProvider = createDoubaoCliSetupProvider({
    common,
    doubaoCliRunner: resolvedDoubaoCliRunner,
    hasCustomRunner: Boolean(doubaoCliRunner),
    launchLogin: launchDoubaoCliLogin,
    homeDir,
    env,
    platform,
    existsFile,
    log,
  });

  const workbuddyProvider = createWorkBuddySetupProvider({
    common,
    workbuddyAccess,
    homeDir,
    env,
    platform,
  });

  function doubaoAuthItem(
    view: { state: string; message: string },
    mode: "web" | "cli" = "web",
  ): SetupItem {
    if (view.state === "connected") {
      return { key: "doubao_auth", status: "ok", message: view.message };
    }
    if (view.state === "saved") {
      return {
        key: "doubao_auth",
        status: "ok",
        message: `${view.message}（可点击「检测登录状态」验证连接）`,
      };
    }
    if (view.state === "logging_in") {
      return { key: "doubao_auth", status: "missing", message: view.message };
    }
    if (view.state === "expired") {
      return { key: "doubao_auth", status: "outdated", message: view.message };
    }
    if (view.state === "unavailable") {
      return { key: "doubao_auth", status: "unavailable", message: view.message };
    }
    return {
      key: "doubao_auth",
      status: "missing",
      message:
        mode === "cli"
          ? "豆包（本地 CLI 模式）尚未扫码登录；请切换到左侧「豆包」页签完成 doubao login 扫码登录"
          : "尚未登录豆包；请切换到左侧「豆包」页签点击「登录豆包」完成扫码或短信登录",
    };
  }

  function workbuddyAuthItem(view: {
    mode?: string;
    state: string;
    message: string;
  }): SetupItem {
    if (view.state === "authorized") {
      return { key: "workbuddy_auth", status: "ok", message: view.message };
    }
    if (view.state === "expired") {
      return { key: "workbuddy_auth", status: "outdated", message: view.message };
    }
    if (view.state === "offline" || view.state === "unavailable") {
      return { key: "workbuddy_auth", status: "unavailable", message: view.message };
    }
    return {
      key: "workbuddy_auth",
      status: "missing",
      message:
        view.message ||
        (view.mode === "remote-channel"
          ? "WorkBuddy 远程通道尚未就绪；请前往「Conch 海螺 → 配置 → WorkBuddy」重新检测"
          : "尚未完成 WorkBuddy 开放平台 OAuth 2.1 授权；请前往「Conch 海螺 → 配置 → WorkBuddy」配置并授权"),
    };
  }

  async function finish(
    report: SetupReport,
    blocking: boolean,
    selected: string[] = [],
  ): Promise<SetupReport> {
    const mode = resolvedDoubaoModeStore.mode();
    // 仅在勾选或已安装 doubao-notify 时按需读取当前豆包模式的登录态，未触达豆包时保持懒加载。
    if (report.agent !== "doubao" && selected.includes("doubao-notify")) {
      if (mode === "cli") {
        const cli = await doubaoCliProvider.inspectCliStatus();
        const auth = doubaoCliStatusToAccessView(cli);
        report.doubao_cli = cli;
        report.doubao_auth = auth;
        if (!report.items.some((i) => i.key === "doubao_auth")) {
          report.items.push(doubaoAuthItem(auth, "cli"));
        }
      } else if (doubaoStatus) {
        const auth = doubaoStatus();
        report.doubao_auth = auth;
        if (!report.items.some((i) => i.key === "doubao_auth")) {
          report.items.push(doubaoAuthItem(auth, "web"));
        }
      }
    }
    if (
      report.agent !== "workbuddy" &&
      selected.includes("workbuddy-notify") &&
      workbuddyAccess
    ) {
      const wb =
        workbuddyAccess.mode() === "remote-channel"
          ? await workbuddyAccess.discoverRemote(false)
          : workbuddyAccess.status();
      report.workbuddy_auth = wb;
      if (!report.items.some((i) => i.key === "workbuddy_auth")) {
        report.items.push(workbuddyAuthItem(wb));
      }
    }
    const changed = report.items.some(
      (i) => i.action && i.action !== "skipped" && i.action !== "none",
    );
    const pending = report.items.some((i) => i.status !== "ok");
    const unavailable =
      blocking ||
      report.items.some(
        (i) => i.key === "push_server" && i.status === "unavailable",
      );
    report.overall = unavailable
      ? "unavailable"
      : pending
        ? "needs_action"
        : changed
          ? "changed"
          : "ok";
    const steps: string[] = [...(report.next_steps ?? [])];
    if (
      report.agent !== "doubao" &&
      report.doubao_auth &&
      !["saved", "connected"].includes(report.doubao_auth.state)
    ) {
      steps.push(
        mode === "cli"
          ? "使用 doubao-notify（本地 CLI 模式）需要本机已安装并扫码登录 doubao CLI：请切换到左侧「豆包」页签查看安装与 doubao login 扫码登录引导"
          : "使用 doubao-notify 需要本机已登录豆包：请切换到左侧「豆包」页签点击「登录豆包」在独立浏览器窗口完成扫码或短信登录",
      );
    }
    if (
      report.agent !== "workbuddy" &&
      report.workbuddy_auth &&
      report.workbuddy_auth.state !== "authorized"
    ) {
      steps.push(
        report.workbuddy_auth.mode === "remote-channel"
          ? "使用 workbuddy-notify（远程通道模式）需先在 WorkBuddy 桌面端接通飞书远程通道并登录本机 lark-cli：请切换到左侧「WorkBuddy」页签点击「重新检测」"
          : "使用 workbuddy-notify（开放平台模式）需要先完成 OAuth 2.1 授权并保持 PC 本地助理在线：请切换到左侧「WorkBuddy」页签填写应用凭据并完成授权",
      );
    }
    if (report.items.some((i) => i.key === "shell" && i.status === "ok")) {
      const quotedRc = `'${claudeProvider.rcFile()!.replaceAll("'", "'\\''")}'`;
      steps.push(
        `若终端在安装或修复前已打开，请新开终端，或退出 Claude 后执行 source ${quotedRc}，再运行 claude 或 claude --resume <会话 ID>；仅退出 Claude 再恢复会话不会重新加载 shell 配置。可用 type claude 确认函数已加载`,
      );
    }
    if (report.sessions?.need_restart.length) {
      steps.push(
        `以下 ${report.sessions.need_restart.length} 个运行中的 Claude 会话未发现在线 channel 登记；请退出 Claude，新开终端或重新加载 shell 配置后，再用 claude --resume <会话 ID> 重新进入：${report.sessions.need_restart.join("、")}`,
      );
    }
    if (report.agent === "claude" && !blocking && changed)
      steps.push("建议运行一次连通测试，确认消息能送进会话");
    if (
      report.agent === "agy" &&
      !blocking &&
      (report.sessions?.online ?? 0) === 0
    ) {
      steps.push(
        `如需从外部 Agent 或 DSH 向 Antigravity 桌面已有会话发送消息或创建桌面可见会话，请在 Antigravity 的 Automations（Sidecars）面板中打开「${AGY_SIDECAR_DISPLAY_NAME}」开关（主动通知与历史订阅无需开启即可使用）`,
      );
    }
    if (
      report.agent === "codex" &&
      !blocking &&
      platform === "win32" &&
      report.items.some((i) => i.key === "codex_ps_shim")
    ) {
      steps.push(
        "Windows PowerShell 下若后续通过 npm 升级 Codex CLI 重新生成了 codex.ps1 导致拦截报错（PSSecurityException），可再次点击「安装 / 修复」备份移除 .ps1，或在终端显式运行 codex.cmd",
      );
    }
    report.next_steps = steps;
    report.optional_skills = common.catalog();
    report.installed_optional_skills = common.installedOptionalSkills(
      report.agent,
    );
    return report;
  }

  function isAgentConfigured(report: SetupReport): boolean {
    const installedSet = new Set(report.installed_optional_skills ?? []);
    return report.items.some(
      (item) =>
        (CONFIGURED_ITEM_KEYS.has(item.key) || installedSet.has(item.key)) &&
        item.status !== "missing" &&
        item.status !== "unavailable",
    );
  }

  let cachedOverview: SetupOverview | null = null;
  let overviewMutationEpoch = 0;
  function invalidateOverviewCache(): void {
    overviewMutationEpoch += 1;
    cachedOverview = null;
  }
  const doubaoInstaller = createDoubaoCliInstaller({
    homeDir, env, platform, existsFile, nodePath: resolvedNodePath,
    includeStandardFallbacks: allowStandardNpmFallback,
    runCli: resolvedDoubaoCliRunner,
    invalidate: invalidateOverviewCache,
  });
  let startupSyncPromise: Promise<SetupOverview> | null = null;
  let startupSyncInFlight: Promise<SetupOverview> | null = null;
  let startupSyncEpoch = 0;
  const startupUpdatedByAgent = new Map<Agent, string[]>();

  function detectLocalAgent(report: SetupReport): DetectedAgentStatus {
    const primaryKey = report.agent;
    const item = report.items.find((i) => i.key === primaryKey);
    if (item?.status === "ok") {
      return { installed: true, reason: item.message };
    }
    // Codex Desktop 已安装但尚未安装独立 CLI 时，codex 检查项为 missing 但文案明确标明检测到桌面端。
    if (
      primaryKey === "codex" &&
      item?.status === "missing" &&
      item.message.includes("桌面端")
    ) {
      return { installed: true, reason: "已检测到 Codex 桌面端" };
    }
    if (isAgentConfigured(report)) {
      return { installed: true, reason: "已配置接入" };
    }
    return {
      installed: false,
      reason: item?.message ?? `本机未检测到 ${primaryKey}`,
    };
  }

  function toAgentOverview(
    report: SetupReport,
    updatedItems: string[],
  ): SetupAgentOverview {
    const detected = detectLocalAgent(report);
    return {
      agent: report.agent,
      configured: isAgentConfigured(report),
      detected: detected.installed,
      detected_reason: detected.reason,
      overall: report.overall,
      version: report.version,
      installed_optional_skills: report.installed_optional_skills ?? [],
      outdated: report.items.filter((i) => i.status === "outdated"),
      missing: report.items.filter((i) => i.status === "missing"),
      conflict: report.items.filter((i) => i.status === "conflict"),
      updated_items: updatedItems,
      next_steps: report.next_steps,
    };
  }

  async function buildDoubaoOverview(
    agents: SetupAgentOverview[],
  ): Promise<SetupDoubaoOverview | undefined> {
    const modeConfig = resolvedDoubaoModeStore.read();
    if (!doubaoStatus && modeConfig.mode !== "cli") return undefined;
    const installedOn = agents
      .filter((a) => a.installed_optional_skills.includes("doubao-notify"))
      .map((a) => a.agent);
    if (modeConfig.mode === "cli") {
      const cli = await doubaoCliProvider.inspectCliStatus();
      const auth = doubaoCliStatusToAccessView(cli);
      return {
        mode: "cli",
        cli_model: modeConfig.cli_model,
        cli_permission_mode: modeConfig.cli_permission_mode,
        configured: cli.installed && cli.state === "connected",
        auth,
        cli,
        installed_on: installedOn,
      };
    }
    const auth = doubaoStatus!();
    return {
      mode: "web",
      cli_model: modeConfig.cli_model,
      cli_permission_mode: modeConfig.cli_permission_mode,
      configured: auth.state === "connected" || auth.state === "saved",
      auth,
      installed_on: installedOn,
    };
  }

  async function buildWorkBuddyOverview(
    agents: SetupAgentOverview[],
    refresh = false,
  ): Promise<SetupWorkBuddyOverview | undefined> {
    if (!workbuddyAccess) return undefined;
    const view =
      workbuddyAccess.mode() === "remote-channel"
        ? await workbuddyAccess.discoverRemote(refresh)
        : workbuddyAccess.status();
    const installedOn = agents
      .filter((a) => a.installed_optional_skills.includes("workbuddy-notify"))
      .map((a) => a.agent);
    if (
      resolvedDoubaoModeStore.mode() === "cli" &&
      common.installedOptionalSkills("doubao").includes("workbuddy-notify")
    ) {
      installedOn.push("doubao");
    }
    const wbInstalledSkills = common
      .installedOptionalSkills("workbuddy")
      .filter((name) => name !== "workbuddy-notify");
    const coreSkillsInstalled =
      common.skillItem("workbuddy").status === "ok" &&
      common.creatorItem("workbuddy").status === "ok";
    return {
      mode: view.mode,
      channel: view.mode === "remote-channel" ? (view.remote?.channel ?? "feishu") : null,
      configured: view.state === "authorized",
      state: view.state,
      message: view.message,
      online: view.online,
      installed_on: installedOn,
      skills_dir: workbuddySkills,
      core_skills_installed: coreSkillsInstalled,
      installed_skills: wbInstalledSkills,
    };
  }

  function updateCachedOverviewForAgent(report: SetupReport): void {
    overviewMutationEpoch += 1;
    if (!cachedOverview) return;
    // 若首次创建了共享通知凭证，可能连带消除其他 Agent 的 missing 项，回退由下次 overview 全量重建。
    if (
      report.items.some(
        (i) => i.key === "notification" && i.action === "installed",
      )
    ) {
      cachedOverview = null;
      return;
    }
    if (report.agent === "workbuddy") {
      const wbInstalledSkills = common
        .installedOptionalSkills("workbuddy")
        .filter((name) => name !== "workbuddy-notify");
      const coreSkillsInstalled =
        common.skillItem("workbuddy").status === "ok" &&
        common.creatorItem("workbuddy").status === "ok";
      if (cachedOverview.workbuddy) {
        cachedOverview = {
          ...cachedOverview,
          checked_at: now(),
          workbuddy: {
            ...cachedOverview.workbuddy,
            skills_dir: workbuddySkills,
            core_skills_installed: coreSkillsInstalled,
            installed_skills: wbInstalledSkills,
          },
        };
      }
      return;
    }
    if (report.agent === "doubao") {
      const hasWbOnDoubao =
        resolvedDoubaoModeStore.mode() === "cli" &&
        common.installedOptionalSkills("doubao").includes("workbuddy-notify");
      const workbuddy = cachedOverview.workbuddy
        ? {
            ...cachedOverview.workbuddy,
            installed_on: [
              ...cachedOverview.workbuddy.installed_on.filter(
                (a) => a !== "doubao",
              ),
              ...(hasWbOnDoubao ? (["doubao"] as Agent[]) : []),
            ],
          }
        : undefined;
      cachedOverview = {
        ...cachedOverview,
        checked_at: now(),
        ...(workbuddy ? { workbuddy } : {}),
      };
      return;
    }
    if (!ALL_AGENTS.includes(report.agent)) {
      cachedOverview = null;
      return;
    }
    const nextAgent = toAgentOverview(
      report,
      startupUpdatedByAgent.get(report.agent) ?? [],
    );
    const agents = cachedOverview.agents.some((a) => a.agent === report.agent)
      ? cachedOverview.agents.map((a) =>
          a.agent === report.agent ? nextAgent : a,
        )
      : [...cachedOverview.agents, nextAgent];
    const doubao = cachedOverview.doubao
      ? {
          ...cachedOverview.doubao,
          installed_on: agents
            .filter((a) =>
              a.installed_optional_skills.includes("doubao-notify"),
            )
            .map((a) => a.agent),
        }
      : undefined;
    const hasWbOnDoubao =
      resolvedDoubaoModeStore.mode() === "cli" &&
      common.installedOptionalSkills("doubao").includes("workbuddy-notify");
    const workbuddy = cachedOverview.workbuddy
      ? {
          ...cachedOverview.workbuddy,
          installed_on: [
            ...agents
              .filter((a) =>
                a.installed_optional_skills.includes("workbuddy-notify"),
              )
              .map((a) => a.agent),
            ...(hasWbOnDoubao ? (["doubao"] as Agent[]) : []),
          ],
        }
      : undefined;
    const detectedAgents = buildDetectedAgents(agents, doubao, workbuddy);
    const configuredAgents = agents.filter((a) => a.configured);
    const firstTime =
      configuredAgents.length === 0 &&
      !doubao?.configured &&
      !workbuddy?.configured;
    const needsAttention =
      configuredAgents.some(
        (a) =>
          a.outdated.length > 0 ||
          a.missing.length > 0 ||
          a.conflict.length > 0 ||
          a.overall === "unavailable",
      ) ||
      doubao?.auth.state === "expired" ||
      workbuddy?.state === "expired";
    const showBanner =
      needsAttention ||
      (!cachedOverview.dismissed &&
        (cachedOverview.upgraded ||
          cachedOverview.auto_synced_count > 0 ||
          firstTime));
    cachedOverview = {
      ...cachedOverview,
      first_time: firstTime,
      needs_attention: needsAttention,
      show_banner: showBanner,
      checked_at: now(),
      agents,
      ...(doubao ? { doubao } : {}),
      ...(workbuddy ? { workbuddy } : {}),
      detected_agents: detectedAgents,
    };
  }

  function buildDetectedAgents(
    agents: SetupAgentOverview[],
    doubao?: SetupDoubaoOverview,
    workbuddy?: SetupWorkBuddyOverview,
  ): Record<string, DetectedAgentStatus> {
    const map: Record<string, DetectedAgentStatus> = {};
    for (const a of agents) {
      map[a.agent] = {
        installed: a.detected === true || a.configured,
        reason: a.detected_reason ?? (a.configured ? "已配置接入" : "本机未检测到"),
      };
    }
    if (doubao) {
      if (doubao.mode === "cli") {
        const cli = doubao.cli;
        map.doubao = {
          installed: doubao.configured,
          reason:
            cli?.state === "connected"
              ? `豆包 CLI ${cli.version ?? ""} 已登录`.trim()
              : cli?.state === "not_installed"
                ? "未安装豆包 CLI"
                : cli?.state === "expired"
                  ? "豆包 CLI 登录已失效"
                  : "豆包 CLI 尚未扫码登录",
        };
      } else {
        map.doubao = {
          installed: doubao.configured,
          reason:
            doubao.auth.state === "connected"
              ? "豆包已连接"
              : doubao.auth.state === "saved"
                ? "豆包登录态已保存"
                : doubao.auth.state === "expired"
                  ? "豆包登录已失效"
                  : "豆包尚未登录",
        };
      }
    }
    if (workbuddy) {
      map.workbuddy = {
        installed: workbuddy.configured,
        reason: workbuddy.message,
      };
    }
    return map;
  }

  async function composeOverview(
    agents: SetupAgentOverview[],
    state: SetupVersionState,
    refreshWorkBuddy = false,
  ): Promise<SetupOverview> {
    const doubao = await buildDoubaoOverview(agents);
    const workbuddy = await buildWorkBuddyOverview(agents, refreshWorkBuddy);
    const detectedAgents = buildDetectedAgents(agents, doubao, workbuddy);
    const configuredAgents = agents.filter((a) => a.configured);
    const firstTime =
      configuredAgents.length === 0 && !doubao?.configured && !workbuddy?.configured;
    const upgraded = Boolean(
      state.previous_version && state.previous_version !== pluginVersion,
    );
    const dismissed = state.dismissed_version === pluginVersion;
    const autoSyncedCount = agents.reduce(
      (sum, a) => sum + a.updated_items.length,
      0,
    );
    const needsAttention =
      configuredAgents.some(
        (a) =>
          a.outdated.length > 0 ||
          a.missing.length > 0 ||
          a.conflict.length > 0 ||
          a.overall === "unavailable",
      ) ||
      doubao?.auth.state === "expired" ||
      workbuddy?.state === "expired";
    const showBanner =
      needsAttention || (!dismissed && (upgraded || autoSyncedCount > 0 || firstTime));
    return {
      plugin_version: pluginVersion,
      previous_version: state.previous_version,
      upgraded,
      dismissed,
      first_time: firstTime,
      auto_synced_count: autoSyncedCount,
      needs_attention: needsAttention,
      show_banner: showBanner,
      checked_at: now(),
      agents,
      ...(doubao ? { doubao } : {}),
      ...(workbuddy ? { workbuddy } : {}),
      detected_agents: detectedAgents,
    };
  }

  async function checkBase(
    agent: Agent,
    selected: string[] = [],
  ): Promise<SetupReport> {
    if (agent === "workbuddy") {
      const { report, blocking } = await workbuddyProvider.check(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "doubao") {
      if (resolvedDoubaoModeStore.mode() !== "cli") {
        throw new TypeError(
          "豆包当前为云端网页模式，无需本机客户端安装；请在「豆包」页签切换为「本地 CLI 模式」或在网页模式中点击「登录豆包」",
        );
      }
      const { report, blocking } = await doubaoCliProvider.check(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "codex") {
      const { report, blocking } = await codexProvider.check(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "agy") {
      const { report, blocking } = await agyProvider.check(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "hermes") {
      const { report, blocking } = await hermesProvider.check(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "grok") {
      const { report, blocking } = await grokProvider.check(selected);
      return finish(report, blocking, selected);
    }
    const { report, blocking } = await claudeProvider.check(selected);
    return await finish(report, blocking, selected);
  }

  async function installBase(
    agent: Agent,
    selected: string[],
  ): Promise<SetupReport> {
    if (agent === "workbuddy") {
      const { report, blocking } = await workbuddyProvider.install(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "doubao") {
      if (resolvedDoubaoModeStore.mode() !== "cli") {
        throw new TypeError(
          "豆包当前为云端网页模式，无需本机客户端安装；请在「豆包」页签切换为「本地 CLI 模式」或在网页模式中点击「登录豆包」",
        );
      }
      const { report, blocking } = await doubaoCliProvider.install(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "codex") {
      const { report, blocking } = await codexProvider.install(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "agy") {
      const { report, blocking } = await agyProvider.install(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "hermes") {
      const { report, blocking } = await hermesProvider.install(selected);
      return await finish(report, blocking, selected);
    }
    if (agent === "grok") {
      const { report, blocking } = await grokProvider.install(selected);
      return finish(report, blocking, selected);
    }
    const { report, blocking } = await claudeProvider.install(selected);
    return await finish(report, blocking, selected);
  }

  // 安全自动同步：仅修复已接入 Agent 中 status === "outdated" 的插件自有配置/Skill，
  // 绝不触碰未接入 Agent、绝不覆盖用户修改导致的 conflict、绝不自动开启 agy_sandbox。
  async function autoFixOutdatedForAgent(
    agent: Agent,
    selected: string[],
  ): Promise<{ report: SetupReport; updated: string[] }> {
    const before = await checkBase(agent, selected);
    const configured = isAgentConfigured(before);
    const blocking = before.overall === "unavailable";
    if (!configured || blocking) return { report: before, updated: [] };
    const outdatedItems = before.items.filter((i) => i.status === "outdated");
    if (outdatedItems.length === 0) return { report: before, updated: [] };
    const updated: string[] = [];
    for (const item of outdatedItems) {
      let fixed: SetupItem | null = null;
      try {
        if (item.key === "skill") fixed = common.fixSkill(agent, item);
        else if (item.key === CREATOR_SKILL)
          fixed = common.fixCreator(agent, item);
        else if (selected.includes(item.key))
          fixed = common.fixRegistered(agent, item, item.key);
        else if (agent === "agy") fixed = agyProvider.autoFixItem(item);
        else if (agent === "codex") fixed = await codexProvider.autoFixItem(item);
        else if (agent === "claude") fixed = await claudeProvider.autoFixItem(item);
      } catch (error) {
        log(
          `启动自动同步 ${agent}/${item.key} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (
        fixed &&
        (fixed.action === "updated" || fixed.action === "installed") &&
        fixed.status === "ok"
      ) {
        updated.push(item.key);
      }
    }
    const after = updated.length > 0 ? await checkBase(agent, selected) : before;
    return { report: after, updated };
  }

  async function inspectOverview(refresh = false): Promise<SetupOverview> {
    const epoch = overviewMutationEpoch;
    const state = common.readState();
    const agents: SetupAgentOverview[] = [];
    for (const agent of ALL_AGENTS) {
      const selected = common.installedOptionalSkills(agent);
      const report = await checkBase(agent, selected);
      agents.push(
        toAgentOverview(report, startupUpdatedByAgent.get(agent) ?? []),
      );
    }
    const overview = await composeOverview(agents, state, refresh);
    if (epoch === overviewMutationEpoch) cachedOverview = overview;
    return overview;
  }

  function syncOnStartup(): Promise<SetupOverview> {
    if (startupSyncPromise) return startupSyncPromise;
    const epoch = overviewMutationEpoch;
    startupSyncEpoch = epoch;
    const run = (async () => {
      const prev = common.readState();
      const nextState: SetupVersionState = {
        ...prev,
        previous_version:
          prev.last_seen_version && prev.last_seen_version !== pluginVersion
            ? prev.last_seen_version
            : prev.last_seen_version === pluginVersion
              ? prev.previous_version
              : null,
        last_seen_version: pluginVersion,
        last_checked_at: now(),
      };
      const autoSyncEnabled =
        env.DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC !== "1";
      const agents: SetupAgentOverview[] = [];
      for (const agent of ALL_AGENTS) {
        const selected = common.installedOptionalSkills(agent);
        if (autoSyncEnabled) {
          const { report, updated } = await autoFixOutdatedForAgent(
            agent,
            selected,
          );
          if (updated.length > 0) startupUpdatedByAgent.set(agent, updated);
          agents.push(toAgentOverview(report, updated));
        } else {
          const report = await checkBase(agent, selected);
          agents.push(toAgentOverview(report, []));
        }
      }
      if (autoSyncEnabled) {
        const wbSelected = common
          .installedOptionalSkills("workbuddy")
          .filter((name) => name !== "workbuddy-notify");
        const wbHasCore =
          common.skillItem("workbuddy").status !== "missing" ||
          common.creatorItem("workbuddy").status !== "missing";
        if (wbHasCore || wbSelected.length > 0) {
          const { updated } = await autoFixOutdatedForAgent(
            "workbuddy",
            wbSelected,
          );
          if (updated.length > 0) startupUpdatedByAgent.set("workbuddy", updated);
        }
      }
      if (
        agents.some((a) => a.updated_items.length > 0) ||
        (startupUpdatedByAgent.get("workbuddy")?.length ?? 0) > 0
      ) {
        nextState.last_synced_version = pluginVersion;
      }
      try {
        common.writeState(nextState);
      } catch (error) {
        log(
          `写入前置安装状态失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const overview = await composeOverview(agents, nextState);
      if (epoch === overviewMutationEpoch) cachedOverview = overview;
      return overview;
    })();
    startupSyncPromise = run;
    startupSyncInFlight = run;
    void run
      .catch(() => {
        if (startupSyncPromise === run) startupSyncPromise = null;
      })
      .finally(() => {
        if (startupSyncInFlight === run) startupSyncInFlight = null;
      });
    return run;
  }

  async function syncConfigured(): Promise<SetupOverview> {
    // 避免与刚启动时仍在进行的自动同步并发写入同一批配置文件。
    if (startupSyncPromise) await startupSyncPromise.catch(() => {});
    const epoch = overviewMutationEpoch;
    const state = common.readState();
    const agents: SetupAgentOverview[] = [];
    for (const agent of ALL_AGENTS) {
      const selected = common.installedOptionalSkills(agent);
      const before = await checkBase(agent, selected);
      if (!isAgentConfigured(before)) {
        agents.push(toAgentOverview(before, []));
        continue;
      }
      const result = await installBase(agent, selected);
      const updated = result.items
        .filter((i) => i.action === "installed" || i.action === "updated")
        .map((i) => i.key);
      if (updated.length > 0) startupUpdatedByAgent.set(agent, updated);
      agents.push(toAgentOverview(result, updated));
    }
    // 已安装 WorkBuddy 本地技能时，一键修复同步更新其过期的核心与可选 Skill。
    const wbSelected = common
      .installedOptionalSkills("workbuddy")
      .filter((name) => name !== "workbuddy-notify");
    const wbHasCore =
      common.skillItem("workbuddy").status !== "missing" ||
      common.creatorItem("workbuddy").status !== "missing";
    if (wbHasCore || wbSelected.length > 0) {
      const wbResult = await installBase("workbuddy", wbSelected);
      const wbUpdated = wbResult.items
        .filter((i) => i.action === "installed" || i.action === "updated")
        .map((i) => i.key);
      if (wbUpdated.length > 0) startupUpdatedByAgent.set("workbuddy", wbUpdated);
    }
    const nextState: SetupVersionState = {
      ...state,
      last_seen_version: pluginVersion,
      last_synced_version: pluginVersion,
      last_checked_at: now(),
    };
    try {
      common.writeState(nextState);
    } catch {
      /* 忽略状态文件写入异常 */
    }
    const overview = await composeOverview(agents, nextState);
    if (epoch === overviewMutationEpoch) cachedOverview = overview;
    return overview;
  }

  async function dismissNotice(): Promise<SetupOverview> {
    const state = common.readState();
    const nextState: SetupVersionState = {
      ...state,
      last_seen_version: pluginVersion,
      dismissed_version: pluginVersion,
    };
    try {
      common.writeState(nextState);
    } catch {
      /* 忽略状态文件写入异常 */
    }
    if (cachedOverview) {
      cachedOverview = await composeOverview(cachedOverview.agents, nextState);
      return cachedOverview;
    }
    return inspectOverview();
  }

  async function requireReady(agent: Agent): Promise<void> {
    if (agent === "doubao") return;
    if (agent === "workbuddy") {
      if (!workbuddyAccess) return;
      if (workbuddyAccess.mode() === "remote-channel") {
        let view = await workbuddyAccess.discoverRemote(false);
        if (view.state !== "authorized") {
          view = await workbuddyAccess.discoverRemote(true);
        }
        if (view.state !== "authorized") {
          throw new TypeError(
            `WorkBuddy 远程通道未就绪，请先在「Conch 海螺 → 配置 → WorkBuddy」检查状态并重新检测：${view.message}`,
          );
        }
        return;
      }
      const view = workbuddyAccess.status();
      if (["unconfigured", "unauthorized", "authorizing", "expired"].includes(view.state)) {
        throw new TypeError(
          `WorkBuddy 接入未就绪，请先在「Conch 海螺 → 配置 → WorkBuddy」完成配置与 OAuth 授权：${view.message}`,
        );
      }
      return;
    }
    const report = await checkBase(agent);
    if (report.overall === "needs_action" || report.overall === "unavailable") {
      const missing = report.items
        .filter((i) => i.status !== "ok")
        .map((i) => i.message)
        .join("；");
      const name =
        ({
          claude: "Claude",
          codex: "Codex",
          agy: "Antigravity",
          hermes: "Hermes",
          grok: "Grok",
        } as Record<string, string>)[agent] ?? agent;
      throw new TypeError(
        `${name} 前置安装未完成，请先在「Conch 海螺 → 配置」完成安装：${missing}`,
      );
    }
  }

  return {
    async check(agent: Agent, selection?: unknown) {
      const selected = common.optionalSkills(selection);
      return agyProvider.withSandbox(await checkBase(agent, selected), selected);
    },
    async install(
      agent: Agent,
      selection?: unknown,
      enableSandbox: unknown = false,
      revision?: string,
    ) {
      const selected = common.optionalSkills(selection);
      if (typeof enableSandbox !== "boolean")
        throw new TypeError("沙箱选项须为布尔值");
      if (enableSandbox && agent !== "agy" && !selected.includes("agy-notify"))
        throw new TypeError("请先选择 Antigravity 或 agy-notify");
      const report = await agyProvider.withSandbox(
        await installBase(agent, selected),
        selected,
        enableSandbox,
        revision,
      );
      updateCachedOverviewForAgent(report);
      return report;
    },
    async overview(options?: { refresh?: boolean }) {
      if (!options?.refresh && cachedOverview) return cachedOverview;
      if (
        !options?.refresh &&
        startupSyncInFlight &&
        startupSyncEpoch === overviewMutationEpoch
      ) {
        return startupSyncInFlight;
      }
      return inspectOverview(options?.refresh === true);
    },
    syncOnStartup,
    syncConfigured,
    dismissNotice,
    async uninstall(): Promise<SetupReport> {
      const report = await claudeProvider.uninstall();
      invalidateOverviewCache();
      return report;
    },
    probeStart: () => claudeProvider.probeStart(),
    probeStatus: () => claudeProvider.probeStatus(),
    syncClaudeAliases: () => claudeProvider.syncAliases(),
    doubaoMode(): DoubaoModeConfig {
      return resolvedDoubaoModeStore.read();
    },
    setDoubaoMode(patch: DoubaoModePatch): DoubaoModeConfig {
      if (patch.mode === "web" && doubaoInstaller.running())
        throw new Error("豆包 CLI 正在安装，请稍后切换接入方式。");
      const updated = resolvedDoubaoModeStore.write(patch);
      invalidateOverviewCache();
      return updated;
    },
    startDoubaoCliInstall() {
      if (resolvedDoubaoModeStore.mode() !== "cli")
        throw new Error("请先切换到本地 CLI 模式。");
      return doubaoInstaller.start();
    },
    doubaoCliInstallStatus: doubaoInstaller.status,
    launchDoubaoCliLogin: () => doubaoCliProvider.launchCliLogin(),
    async workbuddy(action: WorkBuddySetupAction, payload: Record<string, unknown> = {}) {
      if (!workbuddyAccess) {
        throw new Error("WorkBuddy 接入服务未就绪");
      }
      if (action === "status") {
        const current = workbuddyAccess.status();
        if (current.mode === "remote-channel" && !current.remote) {
          return await workbuddyAccess.discoverRemote(false);
        }
        return current;
      }
      if (action === "set_mode") {
        const nextMode = parseWorkBuddyMode(payload.mode);
        let view = workbuddyAccess.setMode(nextMode);
        if (nextMode === "remote-channel" && !view.remote) {
          view = await workbuddyAccess.discoverRemote(false);
        }
        invalidateOverviewCache();
        return view;
      }
      if (action === "discover") {
        const view = await workbuddyAccess.discoverRemote(true);
        invalidateOverviewCache();
        return view;
      }
      if (action === "test_connection") {
        const view = await workbuddyAccess.testConnection();
        invalidateOverviewCache();
        return view;
      }
      if (action === "save_config") {
        const view = workbuddyAccess.saveConfig({
          client_id: typeof payload.client_id === "string" ? payload.client_id : "",
          client_secret:
            typeof payload.client_secret === "string" ? payload.client_secret : undefined,
          redirect_uri:
            typeof payload.redirect_uri === "string" ? payload.redirect_uri : "",
          api_base_url:
            typeof payload.api_base_url === "string" ? payload.api_base_url : undefined,
        });
        invalidateOverviewCache();
        return view;
      }
      if (action === "reset_config") {
        const view = workbuddyAccess.resetConfig();
        invalidateOverviewCache();
        return view;
      }
      if (action === "auth_start") {
        return await workbuddyAccess.startAuth();
      }
      if (action === "auth_complete") {
        const raw =
          typeof payload.callback_input === "string"
            ? payload.callback_input
            : typeof payload.code === "string"
              ? payload.code
              : "";
        const view = await workbuddyAccess.completeAuth(raw);
        invalidateOverviewCache();
        return view;
      }
      if (action === "auth_cancel") {
        return workbuddyAccess.cancelAuth();
      }
      if (action === "check") {
        const view = await workbuddyAccess.check();
        invalidateOverviewCache();
        return view;
      }
      if (action === "disconnect") {
        const view = workbuddyAccess.disconnect();
        invalidateOverviewCache();
        return view;
      }
      throw new TypeError("WorkBuddy 配置操作无效");
    },
    requireReady,
    // 供页面展示的规则与说明。
    instructions: INSTRUCTIONS,
  };
}

export type SetupService = ReturnType<typeof createSetupService>;
