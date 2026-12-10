import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import {
  resolveHermesCommand,
  resolveHermesDbPath,
  resolveHermesHome,
} from "../../adapters/hermes/paths.js";
import type { SetupCommon } from "./common.js";
import { CREATOR_SKILL, type SetupItem, type SetupReport } from "./types.js";

function inspectHermesConfig(hermesHome: string, exists: (p: string) => boolean): string[] {
  const hints: string[] = [];
  const configPath = join(hermesHome, "config.yaml");
  const hasConfig = exists(configPath);
  const hasAuth = exists(join(hermesHome, ".env")) || exists(join(hermesHome, "auth.json"));
  if (!hasConfig && !hasAuth) {
    hints.push(
      "尚未检测到 Hermes 模型配置（config.yaml / .env / auth.json）；请先在终端运行 hermes setup 完成模型配置，再使用无头新建或续接",
    );
    return hints;
  }
  if (!hasConfig) return hints;
  let raw = "";
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return hints;
  }
  const lines = raw.split(/\r?\n/);
  let section = "";
  let terminalBackend: string | null = null;
  let encryptionEnabled = false;
  for (const line of lines) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const topMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (topMatch) {
      section = topMatch[1]!.toLowerCase();
      continue;
    }
    const childMatch = line.match(/^\s{2,}([a-zA-Z0-9_-]+):\s*(.+?)\s*$/);
    if (!childMatch) continue;
    const key = childMatch[1]!.toLowerCase();
    const val = childMatch[2]!.replace(/^['"]|['"]$/g, "").trim().toLowerCase();
    if (section === "terminal" && key === "backend" && val) {
      terminalBackend = val;
    } else if (section === "session_encryption" && key === "enabled" && val === "true") {
      encryptionEnabled = true;
    }
  }
  if (terminalBackend && terminalBackend !== "local") {
    hints.push(
      `检测到 Hermes terminal.backend 为「${terminalBackend}」（非 local）；容器或远程终端默认无法访问宿主机 127.0.0.1 与 ~/.dsh 凭证，可能导致 Hermes 内调用 dsh-notify 或接力 Skill 失败（订阅与从 DSH 侧发起续接不受影响）`,
    );
  }
  if (encryptionEnabled) {
    hints.push(
      "检测到 Hermes 开启了 session_encryption.enabled；只读 state.db 无法解析密文内容，订阅增量与 --progress 进度查询将受限",
    );
  }
  return hints;
}

export function createHermesSetupProvider({
  common,
  hermesRunner,
  homeDir,
  env,
  platform,
  existsFile,
  log,
}: {
  common: SetupCommon;
  hermesRunner: ClaudeRunner;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
  log: (text: string) => void;
}) {
  const hermesHome = resolveHermesHome({ env, homeDir, platform, existsFile });
  const dbPath = resolveHermesDbPath({ env, homeDir, platform, existsFile });
  const fileExists = existsFile ?? existsSync;

  async function exec(args: string[], timeoutMs = 15_000) {
    try {
      const result = await hermesRunner(args, { timeoutMs });
      log(
        `hermes ${args.join(" ")} → 退出码 ${result.code}${result.timedOut ? "（超时）" : ""}\n${(result.stdout + result.stderr).trim().slice(0, 2000)}`,
      );
      return result;
    } catch (error) {
      log(
        `hermes ${args.join(" ")} → 无法执行：${error instanceof Error ? error.message : String(error)}`,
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
          key: "hermes",
          status: "ok",
          message: version
            ? `Hermes Agent ${version}（无头模式，无需打开会话）`
            : "已检测到 Hermes CLI（无头模式，无需打开会话）",
        },
      };
    }
    const cli = resolveHermesCommand({ env, homeDir, platform, existsFile });
    const hasDb = existsFile ? existsFile(dbPath) : existsSync(dbPath);
    if (cli.found) {
      return {
        version: null,
        item: {
          key: "hermes",
          status: "unavailable",
          message: `已找到 ${cli.command}，但执行 hermes --version 失败，请确认 Hermes 运行环境正常`,
        },
      };
    }
    if (hasDb) {
      return {
        version: null,
        item: {
          key: "hermes",
          status: "unavailable",
          message:
            "检测到 Hermes state.db，但未找到 hermes CLI 命令；请确认 hermes 在 PATH 中或设置 DSH_HERMES_BIN",
        },
      };
    }
    return {
      version: null,
      item: {
        key: "hermes",
        status: "unavailable",
        message: "未检测到 Hermes CLI（hermes），请先安装 Hermes Agent",
      },
    };
  }

  async function check(
    selected: string[] = [],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const { item: hermes, version } = await versionCheck();
    const items: SetupItem[] = [hermes];
    const blocking = hermes.status === "unavailable";
    const server = common.pushServerItem();
    if (server) items.push(server);
    items.push(
      common.notificationItem(),
      common.skillItem("hermes"),
      common.creatorItem("hermes"),
    );
    items.push(...selected.map((name) => common.skillItem("hermes", name)));
    const nextSteps = blocking ? [] : inspectHermesConfig(hermesHome, fileExists);
    return {
      blocking,
      report: {
        agent: "hermes",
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
      else if (item.status === "conflict" || item.status === "unavailable")
        fixed.push({ ...item, action: "none" });
      else if (item.key === "notification")
        fixed.push(common.fixNotification(item));
      else if (item.key === "skill") fixed.push(common.fixSkill("hermes", item));
      else if (item.key === CREATOR_SKILL || selected.includes(item.key))
        fixed.push(common.fixSkill("hermes", item, item.key));
      else fixed.push({ ...item, action: "none" });
    }
    report.items = fixed;
    return { report, blocking: false };
  }

  return { check, install };
}
