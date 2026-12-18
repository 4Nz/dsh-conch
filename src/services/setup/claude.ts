import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import { CHANNEL_NAME } from "../../channel/server.js";
import {
  defaultAgentAliasConfig,
  type AgentAliasStore,
} from "../agent-aliases.js";
import type { ChannelCredentialService } from "../credentials.js";
import type {
  ClaudeChannelService,
  ListClaudeAgents,
} from "../claude-channel.js";
import type { SetupCommon } from "./common.js";
import {
  BLOCK_END,
  BLOCK_START_RE,
  INCLUDE,
  RULE_MARK_RE,
  aliasesRuleText,
  extractBlock,
  removeBlock,
  ruleText,
  shellBlock,
} from "./templates.js";
import {
  CREATOR_SKILL,
  SETUP_VERSION,
  type ProbeState,
  type SetupItem,
  type SetupReport,
} from "./types.js";

export function createClaudeSetupProvider({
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
}: {
  common: SetupCommon;
  run: ClaudeRunner;
  channel: Pick<ClaudeChannelService, "registrations" | "probe">;
  listAgents: ListClaudeAgents;
  channelCredentials: Pick<ChannelCredentialService, "reset" | "verify">;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  resolvedNodePath: string;
  electronRunAsNode: boolean;
  channelEntry: string;
  agentAliases?: Pick<AgentAliasStore, "read" | "file">;
  now: () => number;
  log: (text: string) => void;
}) {
  const claudeDir = env.CLAUDE_CONFIG_DIR ?? join(homeDir, ".claude");
  const claudeJson = env.CLAUDE_CONFIG_DIR
    ? join(env.CLAUDE_CONFIG_DIR, ".claude.json")
    : join(homeDir, ".claude.json");
  const ruleFile = join(claudeDir, "agent-relay.md");
  const aliasesFile = join(claudeDir, "agent-relay", "aliases.md");
  const claudeMd = join(claudeDir, "CLAUDE.md");
  const tokenPath = join(claudeDir, "agent-relay", "channel-token");
  let probeState: ProbeState = { status: "idle" };

  function expectedAliasesText(): string {
    return aliasesRuleText(agentAliases?.read() ?? defaultAgentAliasConfig());
  }

  function writeAliasesAtomically(content: string): void {
    mkdirSync(dirname(aliasesFile), { recursive: true, mode: 0o700 });
    const temporary = `${aliasesFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, content, { flag: "wx" });
      renameSync(temporary, aliasesFile);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  function syncAliases(): boolean {
    // 仅在 Claude 已写入 Agent Relay 规则或已存在 aliases.md 时同步，绝不触碰未接入 Claude 的机器。
    if (!existsSync(ruleFile) && !existsSync(aliasesFile)) return false;
    const expected = expectedAliasesText();
    if (common.read(aliasesFile) === expected) return false;
    writeAliasesAtomically(expected);
    return true;
  }

  async function exec(args: string[], timeoutMs = 15_000) {
    try {
      const result = await run(args, { timeoutMs });
      log(
        `claude ${args.join(" ")} → 退出码 ${result.code}${result.timedOut ? "（超时）" : ""}\n${(result.stdout + result.stderr).trim().slice(0, 2000)}`,
      );
      return result;
    } catch (error) {
      log(
        `claude ${args.join(" ")} → 无法执行：${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  function rcFile(): string | null {
    const shell = basename(env.SHELL ?? "");
    if (shell === "zsh") return join(env.ZDOTDIR ?? homeDir, ".zshrc");
    if (shell === "bash") return join(homeDir, ".bashrc");
    return null;
  }

  async function versionCheck(): Promise<{
    item: SetupItem;
    version: string | null;
  }> {
    const result = await exec(["--version"], 10_000);
    const version =
      result?.code === 0
        ? (result.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null)
        : null;
    if (!version)
      return {
        version: null,
        item: {
          key: "claude",
          status: "unavailable",
          message: "未找到可用的 claude 命令，请先安装 Claude Code",
        },
      };
    return {
      version,
      item: { key: "claude", status: "ok", message: `Claude Code ${version}` },
    };
  }

  async function channelFlag(version: string | null): Promise<SetupItem> {
    // 参数存在但缺值时 CLI 报“argument missing”；不支持时报未知选项。
    const result = await exec(["--dangerously-load-development-channels"], 10_000);
    const output = result ? `${result.stdout}\n${result.stderr}` : "";
    if (/argument missing/i.test(output))
      return { key: "channel_flag", status: "ok", message: "支持 channel" };
    if (/unknown option/i.test(output)) {
      return {
        key: "channel_flag",
        status: "unavailable",
        message: `当前版本 Claude（${version ?? "未知"}）不支持 --dangerously-load-development-channels（可能为上游参数变更）；若已安装 shell 函数，可设置 DSH_AGENT_RELAY_DISABLE_CHANNEL=1 临时绕过或执行卸载`,
      };
    }
    return {
      key: "channel_flag",
      status: "unavailable",
      message: `当前版本 Claude（${version ?? "未知"}）不支持 channel`,
    };
  }

  function channelServer(): SetupItem {
    return existsSync(channelEntry)
      ? {
          key: "channel_server",
          status: "ok",
          message: "channel server 已随插件安装",
        }
      : {
          key: "channel_server",
          status: "unavailable",
          message: "插件安装包缺少 channel server，请重新安装插件",
        };
  }

  function mcpConfig(): {
    command: string;
    args: string[];
    env?: Record<string, string>;
  } {
    return electronRunAsNode
      ? {
          command: resolvedNodePath,
          args: [channelEntry],
          env: { ELECTRON_RUN_AS_NODE: "1" },
        }
      : { command: resolvedNodePath, args: [channelEntry] };
  }

  function mcpItem(): SetupItem {
    let config: Record<string, unknown> | null = null;
    try {
      const text = common.read(claudeJson);
      config = text ? JSON.parse(text) : null;
    } catch {
      return {
        key: "mcp",
        status: "conflict",
        message: `${claudeJson} 无法解析，请检查后重试`,
      };
    }
    const servers = (config?.mcpServers ?? {}) as Record<
      string,
      { command?: unknown; args?: unknown; env?: Record<string, unknown> }
    >;
    const current = servers[CHANNEL_NAME];
    if (!current)
      return {
        key: "mcp",
        status: "missing",
        message: "未登记 agent-relay MCP server",
      };
    const expected = mcpConfig();
    const args = Array.isArray(current.args) ? current.args : [];
    const currentElectronEnv = current.env?.ELECTRON_RUN_AS_NODE;
    const envMatches = electronRunAsNode
      ? currentElectronEnv === "1"
      : currentElectronEnv === undefined;
    if (
      current.command === expected.command &&
      args.length === 1 &&
      args[0] === expected.args[0] &&
      envMatches
    )
      return {
        key: "mcp",
        status: "ok",
        message: "agent-relay MCP server 已登记",
      };
    if (
      typeof args[0] === "string" &&
      /[\\/]lib[\\/]channel[\\/]main\.js$/.test(args[0])
    )
      return {
        key: "mcp",
        status: "outdated",
        message: "agent-relay MCP server 指向旧的插件路径",
      };
    return {
      key: "mcp",
      status: "conflict",
      message: `用户级 MCP 中已有同名 server「${CHANNEL_NAME}」指向其他程序，请确认后手动删除（claude mcp remove ${CHANNEL_NAME} -s user）`,
    };
  }

  function ruleItem(): SetupItem {
    const text = common.read(ruleFile);
    if (text === null)
      return {
        key: "rule",
        status: "missing",
        message: "未写入 Agent Relay 规则",
      };
    const version = Number(text.match(RULE_MARK_RE)?.[1] ?? NaN);
    if (Number.isNaN(version))
      return {
        key: "rule",
        status: "conflict",
        message: `${ruleFile} 已存在但不是 Agent Relay 写入的，请确认后删除`,
      };
    if (version < SETUP_VERSION || text !== ruleText())
      return {
        key: "rule",
        status: "outdated",
        message: "Agent Relay 规则需要更新",
      };
    if (common.read(aliasesFile) !== expectedAliasesText())
      return {
        key: "rule",
        status: "outdated",
        message: "Agent Relay 昵称视图需要同步",
      };
    return { key: "rule", status: "ok", message: "Agent Relay 规则已写入" };
  }

  function includeItem(): SetupItem {
    const text = common.read(claudeMd) ?? "";
    const count = text
      .split(/\r?\n/)
      .filter((line) => line.trim() === INCLUDE).length;
    if (count === 0)
      return {
        key: "claude_md",
        status: "missing",
        message: `${claudeMd} 未引用 ${INCLUDE}`,
      };
    if (count > 1)
      return {
        key: "claude_md",
        status: "conflict",
        message: `${claudeMd} 中有 ${count} 行 ${INCLUDE}，请删除多余的行`,
      };
    return {
      key: "claude_md",
      status: "ok",
      message: `${claudeMd} 已引用 ${INCLUDE}`,
    };
  }

  function shellItem(): SetupItem {
    const file = rcFile();
    if (!file)
      return {
        key: "shell",
        status: "unavailable",
        message: `暂不支持当前 shell（${env.SHELL ?? "未知"}），请手动为 claude 添加 --dangerously-load-development-channels server:${CHANNEL_NAME}`,
      };
    const text = common.read(file) ?? "";
    const starts = [...text.matchAll(BLOCK_START_RE)];
    const ends = text.split(/\r?\n/).filter((line) => line === BLOCK_END).length;
    if (starts.length === 0 && ends === 0)
      return {
        key: "shell",
        status: "missing",
        message: `${file} 中未写入 claude 函数`,
      };
    if (starts.length !== 1 || ends !== 1)
      return {
        key: "shell",
        status: "conflict",
        message: `${file} 中 Agent Relay 标记不成对或重复，请手动整理后重试`,
      };
    const block = extractBlock(text);
    if (Number(starts[0][1]) < SETUP_VERSION || block !== shellBlock())
      return {
        key: "shell",
        status: "outdated",
        message: `${file} 中的 claude 函数需要更新`,
      };
    return {
      key: "shell",
      status: "ok",
      message: `${file} 已写入 claude 函数；不代表已打开的终端已加载该函数`,
    };
  }

  function tokenItem(): SetupItem {
    const token = common.read(tokenPath)?.trim();
    if (!token)
      return {
        key: "credential",
        status: "missing",
        message: "未生成 channel 凭证",
      };
    if (!channelCredentials.verify(token))
      return {
        key: "credential",
        status: "outdated",
        message: "channel 凭证与 Relay 不一致，需要重新生成",
      };
    return { key: "credential", status: "ok", message: "channel 凭证已就绪" };
  }

  async function sessions() {
    const online = channel.registrations();
    const agents = await listAgents();
    if (typeof agents === "string")
      return { online: online.length, need_restart: [] };
    const pids = new Set(online.map((r) => r.pid));
    const initial = new Set(online.map((r) => r.initial_session_id));
    return {
      online: online.length,
      need_restart: agents
        .filter(
          (a) =>
            !(a.pid !== null && pids.has(a.pid)) && !initial.has(a.sessionId),
        )
        .map((a) => a.sessionId),
    };
  }

  async function fixMcp(item: SetupItem): Promise<SetupItem> {
    const backupPath = common.backup(claudeJson);
    if (item.status === "outdated")
      await exec(["mcp", "remove", CHANNEL_NAME, "-s", "user"]);
    const result = await exec([
      "mcp",
      "add-json",
      "-s",
      "user",
      CHANNEL_NAME,
      JSON.stringify(mcpConfig()),
    ]);
    const after = mcpItem();
    if (!result || result.code !== 0 || after.status !== "ok")
      return {
        ...after,
        action: "none",
        message: "登记 MCP server 失败，详情见插件日志",
        backup: backupPath,
      };
    return {
      ...after,
      action: item.status === "missing" ? "installed" : "updated",
      backup: backupPath,
    };
  }

  function fixRule(item: SetupItem): SetupItem {
    const expectedRule = ruleText();
    let backupPath: string | undefined;
    if (common.read(ruleFile) !== expectedRule) {
      backupPath = common.backup(ruleFile);
      common.write(ruleFile, expectedRule);
    }
    const expectedAliases = expectedAliasesText();
    if (common.read(aliasesFile) !== expectedAliases) {
      writeAliasesAtomically(expectedAliases);
    }
    return {
      ...ruleItem(),
      action: item.status === "missing" ? "installed" : "updated",
      ...(backupPath ? { backup: backupPath } : {}),
    };
  }

  function fixInclude(): SetupItem {
    const text = common.read(claudeMd);
    const backupPath = common.backup(claudeMd);
    const base = text ?? "";
    common.write(
      claudeMd,
      `${base}${base && !base.endsWith("\n") ? "\n" : ""}${base ? "\n" : ""}${INCLUDE}\n`,
    );
    return { ...includeItem(), action: "installed", backup: backupPath };
  }

  function fixShell(item: SetupItem): SetupItem {
    const file = rcFile()!;
    const text = common.read(file) ?? "";
    const backupPath = common.backup(file);
    const rest = removeBlock(text);
    common.write(
      file,
      `${rest}${rest && !rest.endsWith("\n") ? "\n" : ""}${rest ? "\n" : ""}${shellBlock()}`,
    );
    return {
      ...shellItem(),
      action: item.status === "missing" ? "installed" : "updated",
      backup: backupPath,
    };
  }

  function fixToken(item: SetupItem): SetupItem {
    const { token } = channelCredentials.reset();
    common.write(tokenPath, `${token}\n`, 0o600);
    return {
      ...tokenItem(),
      action: item.status === "missing" ? "installed" : "updated",
    };
  }

  async function check(
    selected: string[] = [],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const { item: claude, version } = await versionCheck();
    const items: SetupItem[] = [claude];
    if (claude.status === "ok") items.push(await channelFlag(version));
    items.push(channelServer());
    const blocking = items.some((i) => i.status === "unavailable");
    const server = common.pushServerItem();
    if (server) items.push(server);
    // 通知凭证是纯文件检查，与 claude 命令是否可用无关，始终展示。
    items.push(
      common.notificationItem(),
      common.skillItem("claude"),
      common.creatorItem("claude"),
    );
    items.push(...selected.map((name) => common.skillItem("claude", name)));
    if (!blocking)
      items.push(mcpItem(), tokenItem(), ruleItem(), includeItem(), shellItem());
    return {
      blocking,
      report: {
        agent: "claude",
        overall: "ok",
        version,
        items,
        sessions: await sessions(),
        next_steps: [],
      },
    };
  }

  async function install(
    selected: string[],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const { report, blocking } = await check(selected);
    if (blocking) {
      // 通知凭证是纯文件操作，即使 claude 命令不可用也自动生成。
      report.items = report.items.map((i) =>
        i.key === "notification"
          ? common.fixNotification(i)
          : { ...i, action: "none" },
      );
      return { report, blocking: true };
    }
    const fixed: SetupItem[] = [];
    for (const item of report.items) {
      if (item.status === "ok") fixed.push({ ...item, action: "skipped" });
      else if (item.status === "conflict" || item.status === "unavailable")
        fixed.push({ ...item, action: "none" });
      else if (item.key === "mcp") fixed.push(await fixMcp(item));
      else if (item.key === "credential") fixed.push(fixToken(item));
      else if (item.key === "notification")
        fixed.push(common.fixNotification(item));
      else if (item.key === "rule") fixed.push(fixRule(item));
      else if (item.key === "claude_md") fixed.push(fixInclude());
      else if (item.key === "shell") fixed.push(fixShell(item));
      else if (item.key === "skill") fixed.push(common.fixSkill("claude", item));
      else if (item.key === CREATOR_SKILL || selected.includes(item.key))
        fixed.push(common.fixSkill("claude", item, item.key));
      else fixed.push({ ...item, action: "none" });
    }
    report.items = fixed;
    report.sessions = await sessions();
    return { report, blocking: false };
  }

  async function autoFixItem(item: SetupItem): Promise<SetupItem | null> {
    if (item.key === "mcp") return fixMcp(item);
    if (item.key === "credential") return fixToken(item);
    if (item.key === "rule") return fixRule(item);
    if (item.key === "shell") return fixShell(item);
    return null;
  }

  // 卸载 channel 配置；通知 Skill 保留。只删除 Agent Relay 写入的内容。
  async function uninstall(): Promise<SetupReport> {
    const items: SetupItem[] = [];
    const mcp = mcpItem();
    if (mcp.status === "ok" || mcp.status === "outdated") {
      const backupPath = common.backup(claudeJson);
      const result = await exec(["mcp", "remove", CHANNEL_NAME, "-s", "user"]);
      items.push(
        result?.code === 0
          ? {
              key: "mcp",
              status: "missing",
              action: "removed",
              message: "已移除 agent-relay MCP server",
              backup: backupPath,
            }
          : {
              key: "mcp",
              status: mcp.status,
              action: "none",
              message: "移除 MCP server 失败，详情见插件日志",
              backup: backupPath,
            },
      );
    } else items.push({ ...mcp, action: "none" });
    const rule = ruleItem();
    if (rule.status === "ok" || rule.status === "outdated") {
      const backupPath = common.backup(ruleFile);
      rmSync(ruleFile, { force: true });
      rmSync(aliasesFile, { force: true });
      items.push({
        key: "rule",
        status: "missing",
        action: "removed",
        message: "已删除 Agent Relay 规则",
        backup: backupPath,
      });
    } else {
      if (existsSync(aliasesFile)) rmSync(aliasesFile, { force: true });
      items.push({ ...rule, action: "none" });
    }
    const md = common.read(claudeMd);
    if (md !== null && md.split(/\r?\n/).some((l) => l.trim() === INCLUDE)) {
      const backupPath = common.backup(claudeMd);
      common.write(
        claudeMd,
        md
          .split(/\r?\n/)
          .filter((l) => l.trim() !== INCLUDE)
          .join("\n"),
      );
      items.push({
        key: "claude_md",
        status: "missing",
        action: "removed",
        message: `已从 ${claudeMd} 删除 ${INCLUDE}`,
        backup: backupPath,
      });
    } else
      items.push({
        key: "claude_md",
        status: "missing",
        action: "none",
        message: "未引用规则",
      });
    const shell = shellItem();
    const file = rcFile();
    if (file && (shell.status === "ok" || shell.status === "outdated")) {
      const backupPath = common.backup(file);
      common.write(file, removeBlock(common.read(file) ?? ""));
      items.push({
        key: "shell",
        status: "missing",
        action: "removed",
        message: `已从 ${file} 删除 claude 函数`,
        backup: backupPath,
      });
    } else items.push({ ...shell, action: "none" });
    if (existsSync(tokenPath)) {
      rmSync(tokenPath, { force: true });
      items.push({
        key: "credential",
        status: "missing",
        action: "removed",
        message: "已删除 channel 凭证",
      });
    }
    const report: SetupReport = {
      agent: "claude",
      overall: "changed",
      version: null,
      items,
      next_steps: [],
    };
    report.overall = items.some((i) => i.action === "removed")
      ? "changed"
      : "ok";
    report.next_steps = items.some(
      (i) => i.key === "shell" && i.action === "removed",
    )
      ? ["新开终端使 claude 函数的删除生效；已运行的会话退出后不再启用 channel"]
      : [];
    return report;
  }

  // 连通测试：用户新开终端运行 claude，Relay 等到测试开始后新登记的会话，推送探测消息并等 ack。
  function probeStart(): ProbeState {
    if (probeState.status === "waiting") return probeState;
    const startedAt = now();
    probeState = {
      status: "waiting",
      started_at: startedAt,
      instructions: [
        "新开一个终端，在任意目录运行 claude",
        "出现“Loading development channels”警告时按回车选择默认项继续",
        "保持会话空闲，等待 Relay 推送探测消息；收到 ack 后测试结束，可退出该会话",
      ],
    };
    void (async () => {
      let result: Awaited<ReturnType<ClaudeChannelService["probe"]>>;
      try {
        const agents = await listAgents();
        const known = new Set(
          typeof agents === "string" ? [] : agents.map((a) => a.pid),
        );
        result = await channel.probe(
          // 只认测试开始后登记、且不在开始时已运行列表中的进程，排除自检时拉起的临时 server。
          (r) => r.registered_at >= startedAt && !known.has(r.pid),
          (msgId) =>
            `这是 DSH Agent Relay 的连通测试，不需要做任何其他操作。请直接调用 ack 工具，msg_id 为 ${msgId}，summary 写“连通正常”。`,
          { registerTimeoutMs: 180_000, ackTimeoutMs: 120_000 },
        );
      } catch (error) {
        log(
          `连通测试异常：${error instanceof Error ? error.message : String(error)}`,
        );
        result = { status: "no_ack" };
      }
      const finishedAt = now();
      probeState =
        result.status === "acked"
          ? {
              status: "acked",
              started_at: startedAt,
              finished_at: finishedAt,
              message: `连通正常：Claude 已确认收到消息${result.summary ? `（${result.summary.slice(0, 200)}）` : ""}`,
            }
          : {
              status: "failed",
              started_at: startedAt,
              finished_at: finishedAt,
              message:
                result.status === "not_registered"
                  ? "3 分钟内没有新的 Claude 会话启用 channel：请确认已新开终端运行 claude，并在警告框按回车；如启动页提示 channel 不可用，详情见 Claude 启动页"
                  : "channel 已连上，但 Claude 没有确认探测消息：可能被模型忽略或停在权限确认，请在该终端查看",
            };
      log(`连通测试结束：${probeState.status}`);
    })();
    return probeState;
  }

  return {
    rcFile,
    check,
    install,
    autoFixItem,
    syncAliases,
    uninstall,
    probeStart,
    probeStatus: () => probeState,
  };
}
