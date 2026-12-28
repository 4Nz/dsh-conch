import { existsSync, readFileSync } from "node:fs";
import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import {
  resolveGrokAuthPath,
  resolveGrokCommand,
  resolveGrokSearchDbPath,
  resolveGrokSessionsDir,
} from "../../adapters/grok/paths.js";
import type { SetupCommon } from "./common.js";
import { CREATOR_SKILL, type SetupItem, type SetupReport } from "./types.js";

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function inspectAuthRecord(record: Record<string, unknown>): {
  valid: boolean;
  expiredWithoutRefresh: boolean;
} {
  const hasSecret =
    hasNonEmptyString(record.key) ||
    hasNonEmptyString(record.access_token) ||
    hasNonEmptyString(record.token) ||
    hasNonEmptyString(record.session_token) ||
    hasNonEmptyString(record.api_key) ||
    hasNonEmptyString(record.refresh_token);
  if (!hasSecret) return { valid: false, expiredWithoutRefresh: false };
  const hasRefresh = hasNonEmptyString(record.refresh_token);
  if (!hasRefresh && typeof record.expires_at === "string") {
    const expiresAt = Date.parse(record.expires_at);
    if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
      return { valid: false, expiredWithoutRefresh: true };
    }
  }
  return { valid: true, expiredWithoutRefresh: false };
}

function inspectGrokAuth(
  authPath: string,
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean,
): { item: SetupItem; hints: string[] } {
  if (env.XAI_API_KEY?.trim()) {
    return {
      item: {
        key: "grok_auth",
        status: "ok",
        message: "已检测到 XAI_API_KEY 环境变量，Grok 认证就绪",
      },
      hints: [],
    };
  }
  if (env.GROK_AUTH_PROVIDER_COMMAND?.trim()) {
    return {
      item: {
        key: "grok_auth",
        status: "ok",
        message: "已检测到 GROK_AUTH_PROVIDER_COMMAND 外部认证配置",
      },
      hints: [],
    };
  }
  if (!exists(authPath)) {
    return {
      item: {
        key: "grok_auth",
        status: "missing",
        message:
          "未检测到 ~/.grok/auth.json 或 XAI_API_KEY；请先在终端运行 grok login 完成登录",
      },
      hints: [
        "Grok 尚未登录：请先在终端运行 grok login（或设置 XAI_API_KEY），完成后即可使用无头续接与新建任务",
      ],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(authPath, "utf8"));
  } catch {
    return {
      item: {
        key: "grok_auth",
        status: "outdated",
        message:
          "检测到 ~/.grok/auth.json 但内容无法解析；请在终端运行 grok login 重新登录",
      },
      hints: [
        "本机 ~/.grok/auth.json 无法解析，请在终端运行 grok login 重新完成登录",
      ],
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      item: {
        key: "grok_auth",
        status: "missing",
        message:
          "~/.grok/auth.json 中未发现有效登录凭证；请先在终端运行 grok login 完成登录",
      },
      hints: [
        "Grok 尚未登录：请先在终端运行 grok login 完成登录",
      ],
    };
  }

  const root = parsed as Record<string, unknown>;
  // 兼容顶层字段格式与 Grok 实际的多 issuer 映射格式（如 {"https://auth.x.ai::...": { key, refresh_token, ... }}）。
  const topCheck = inspectAuthRecord(root);
  if (topCheck.valid) {
    return {
      item: {
        key: "grok_auth",
        status: "ok",
        message: "已检测到有效的 ~/.grok/auth.json 登录凭证",
      },
      hints: [],
    };
  }
  let sawExpired = topCheck.expiredWithoutRefresh;
  for (const value of Object.values(root)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entryCheck = inspectAuthRecord(value as Record<string, unknown>);
    if (entryCheck.valid) {
      return {
        item: {
          key: "grok_auth",
          status: "ok",
          message: "已检测到有效的 ~/.grok/auth.json 登录凭证",
        },
        hints: [],
      };
    }
    if (entryCheck.expiredWithoutRefresh) sawExpired = true;
  }

  if (sawExpired) {
    return {
      item: {
        key: "grok_auth",
        status: "outdated",
        message:
          "检测到 ~/.grok/auth.json 中的登录凭证已过期且无刷新令牌；请在终端运行 grok login 重新登录",
      },
      hints: [
        "Grok 登录凭证已过期，请在终端运行 grok login 重新认证",
      ],
    };
  }
  return {
    item: {
      key: "grok_auth",
      status: "missing",
      message:
        "~/.grok/auth.json 中未发现有效登录凭证；请先在终端运行 grok login 完成登录",
    },
    hints: [
      "Grok 尚未登录：请先在终端运行 grok login 完成登录",
    ],
  };
}

export function createGrokSetupProvider({
  common,
  grokRunner,
  homeDir,
  env,
  platform,
  existsFile,
  log,
}: {
  common: SetupCommon;
  grokRunner: ClaudeRunner;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
  log: (text: string) => void;
}) {
  const authPath = resolveGrokAuthPath({ env, homeDir, platform, existsFile });
  const searchDbPath = resolveGrokSearchDbPath({
    env,
    homeDir,
    platform,
    existsFile,
  });
  const sessionsDir = resolveGrokSessionsDir({
    env,
    homeDir,
    platform,
    existsFile,
  });
  const fileExists = existsFile ?? existsSync;

  async function exec(args: string[], timeoutMs = 15_000) {
    try {
      const result = await grokRunner(args, { timeoutMs });
      log(
        `grok ${args.join(" ")} → 退出码 ${result.code}${result.timedOut ? "（超时）" : ""}\n${(result.stdout + result.stderr).trim().slice(0, 2000)}`,
      );
      return result;
    } catch (error) {
      log(
        `grok ${args.join(" ")} → 无法执行：${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async function versionCheck(): Promise<{
    item: SetupItem;
    version: string | null;
  }> {
    const result = await exec(["--version"], 15_000);
    const output = result ? `${result.stdout}\n${result.stderr}` : "";
    const version =
      result?.code === 0
        ? (output.match(/\bv?(\d+\.\d+\.\d+)/i)?.[1] ?? null)
        : null;
    if (result?.code === 0) {
      return {
        version,
        item: {
          key: "grok",
          status: "ok",
          message: version
            ? `Grok CLI ${version}（无头模式，无需打开会话）`
            : "已检测到 Grok CLI（无头模式，无需打开会话）",
        },
      };
    }
    const cli = resolveGrokCommand({ env, homeDir, platform, existsFile });
    const hasLocalData =
      fileExists(searchDbPath) || fileExists(authPath) || existsSync(sessionsDir);
    if (cli.found) {
      return {
        version: null,
        item: {
          key: "grok",
          status: "unavailable",
          message: `已找到 ${cli.command}，但执行 grok --version 失败，请确认 Grok 运行环境正常`,
        },
      };
    }
    if (hasLocalData) {
      return {
        version: null,
        item: {
          key: "grok",
          status: "unavailable",
          message:
            "检测到 ~/.grok 本地数据，但未找到 grok CLI 命令；请确认 grok 在 PATH 中或设置 DSH_GROK_BIN",
        },
      };
    }
    return {
      version: null,
      item: {
        key: "grok",
        status: "unavailable",
        message: "未检测到 Grok CLI（grok），请先安装 Grok CLI",
      },
    };
  }

  async function check(
    selected: string[] = [],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const { item: grok, version } = await versionCheck();
    const items: SetupItem[] = [grok];
    const blocking = grok.status === "unavailable";
    const nextSteps: string[] = [];
    if (!blocking) {
      const auth = inspectGrokAuth(authPath, env, fileExists);
      items.push(auth.item);
      nextSteps.push(...auth.hints);
    }
    const server = common.pushServerItem();
    if (server) items.push(server);
    items.push(
      common.notificationItem(),
      common.skillItem("grok"),
      common.creatorItem("grok"),
    );
    items.push(...selected.map((name) => common.skillItem("grok", name)));
    return {
      blocking,
      report: {
        agent: "grok",
        overall: "ok",
        version,
        items,
        next_steps: nextSteps,
      },
    };
  }

  async function install(
    selected: string[],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const { report, blocking } = await check(selected);
    if (blocking) {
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
      else if (
        item.status === "conflict" ||
        item.status === "unavailable" ||
        item.key === "grok_auth"
      )
        fixed.push({ ...item, action: "none" });
      else if (item.key === "notification")
        fixed.push(common.fixNotification(item));
      else if (item.key === "skill") fixed.push(common.fixSkill("grok", item));
      else if (item.key === CREATOR_SKILL || selected.includes(item.key))
        fixed.push(common.fixSkill("grok", item, item.key));
      else fixed.push({ ...item, action: "none" });
    }
    report.items = fixed;
    return { report, blocking: false };
  }

  return { check, install };
}
