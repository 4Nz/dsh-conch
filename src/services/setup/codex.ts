import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import { detectCodexDesktop } from "../../adapters/codex/cli.js";
import {
  checkWindowsCodexPsShim,
  fixWindowsCodexPsShim,
  type CodexInstaller,
  type CodexPsShimItem,
  type Ps1Probe,
} from "../codex-cli-setup.js";
import type { SetupCommon } from "./common.js";
import { CREATOR_SKILL, type SetupItem, type SetupReport } from "./types.js";

export function createCodexSetupProvider({
  common,
  codexRunner,
  codexInstaller,
  onCodexPrefix,
  probePowerShell,
  homeDir,
  env,
  platform,
  existsFile,
  now,
  log,
}: {
  common: SetupCommon;
  codexRunner: ClaudeRunner;
  codexInstaller: CodexInstaller;
  onCodexPrefix?: (prefix: string) => void;
  probePowerShell?: Ps1Probe;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
  now: () => number;
  log: (text: string) => void;
}) {
  let lastCodexNpmPrefix: string | null = null;

  async function exec(args: string[], timeoutMs = 10_000) {
    try {
      const result = await codexRunner(args, { timeoutMs });
      log(
        `codex ${args.join(" ")} → 退出码 ${result.code}${result.timedOut ? "（超时）" : ""}\n${(result.stdout + result.stderr).trim().slice(0, 2000)}`,
      );
      return result;
    } catch (error) {
      log(
        `codex ${args.join(" ")} → 无法执行：${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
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
    if (version)
      return {
        version,
        item: { key: "codex", status: "ok", message: `Codex ${version}` },
      };
    if (codexInstaller.available) {
      const hasDesktop = detectCodexDesktop({ env, platform, homeDir, existsFile });
      return {
        version: null,
        item: {
          key: "codex",
          status: "missing",
          message: hasDesktop
            ? "已检测到 Codex 桌面端，但未安装独立 codex CLI；点击「安装 / 修复」将默认全局安装 @openai/codex"
            : "未检测到可用的 codex 命令；点击「安装 / 修复」将默认执行 npm install -g @openai/codex 安装",
        },
      };
    }
    return {
      version: null,
      item: {
        key: "codex",
        status: "unavailable",
        message: "未找到可用的 codex 命令，请先安装 Codex CLI",
      },
    };
  }

  async function psShimCheck(): Promise<CodexPsShimItem | null> {
    return checkWindowsCodexPsShim({
      env,
      platform,
      homeDir,
      npmPrefix: lastCodexNpmPrefix,
      existsFile,
      readFile: common.read,
      probePs1: probePowerShell,
    });
  }

  function fixPsShim(item: CodexPsShimItem): SetupItem {
    if (!item.ps1Path || !item.cmdPath)
      return {
        key: item.key,
        status: item.status,
        action: "none",
        message: item.message,
      };
    const result = fixWindowsCodexPsShim({
      ps1Path: item.ps1Path,
      cmdPath: item.cmdPath,
      now,
    });
    return {
      key: result.key,
      status: result.status,
      action: result.action,
      message: result.message,
      ...(result.backup ? { backup: result.backup } : {}),
    };
  }

  async function check(
    selected: string[] = [],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const { item: codex, version } = await versionCheck();
    const items: SetupItem[] = [codex];
    const blocking = codex.status === "unavailable";
    if (codex.status === "ok" && platform === "win32") {
      const psShim = await psShimCheck();
      if (psShim)
        items.push({
          key: psShim.key,
          status: psShim.status,
          message: psShim.message,
        });
    }
    const server = common.pushServerItem();
    if (server) items.push(server);
    // 通知 Skill 与通知凭证都是文件级检查，不依赖 codex 命令，始终展示。
    items.push(
      common.notificationItem(),
      common.skillItem("codex"),
      common.creatorItem("codex"),
    );
    items.push(...selected.map((name) => common.skillItem("codex", name)));
    return {
      blocking,
      report: {
        agent: "codex",
        overall: "ok",
        version,
        items,
        next_steps: [],
      },
    };
  }

  async function install(
    selected: string[],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    let { item: codex, version } = await versionCheck();
    let codexAction: SetupItem["action"] = "skipped";
    if (codex.status === "missing" && codexInstaller.available) {
      const installed = await codexInstaller.install();
      if (installed.ok) {
        if (installed.prefix) {
          lastCodexNpmPrefix = installed.prefix;
          onCodexPrefix?.(installed.prefix);
        }
        const verified = await versionCheck();
        if (verified.item.status === "ok") {
          codex = {
            ...verified.item,
            message: `已自动安装 Codex CLI（${verified.version ?? "已就绪"}）`,
          };
          version = verified.version;
          codexAction = "installed";
        } else {
          codex = {
            key: "codex",
            status: "unavailable",
            message:
              "已执行 npm install -g @openai/codex，但仍未检测到可用的 codex 命令；请重启 DSH 或将 npm 全局目录加入 PATH 后重试",
          };
          codexAction = "none";
        }
      } else {
        codex = {
          key: "codex",
          status: "unavailable",
          message: installed.message,
        };
        codexAction = "none";
      }
    } else if (codex.status !== "ok") {
      codexAction = "none";
    }
    const skill = common.skillItem("codex");
    const notification = common.notificationItem();
    const blocking = codex.status === "unavailable";
    const items: SetupItem[] = [{ ...codex, action: codexAction }];
    if (!blocking && platform === "win32") {
      const psShim = await psShimCheck();
      if (psShim) {
        if (psShim.status === "outdated") items.push(fixPsShim(psShim));
        else
          items.push({
            key: psShim.key,
            status: psShim.status,
            action: psShim.status === "ok" ? "skipped" : "none",
            message: psShim.message,
          });
      }
    }
    const server = common.pushServerItem();
    if (server)
      items.push({
        ...server,
        action: server.status === "ok" ? "skipped" : "none",
      });
    // 通知凭证是纯文件操作，与命令是否可用无关，始终确保生成。
    items.push(
      notification.status === "ok"
        ? { ...notification, action: "skipped" as const }
        : common.fixNotification(notification),
    );
    if (blocking || skill.status === "ok")
      items.push({
        ...skill,
        action: blocking ? ("none" as const) : ("skipped" as const),
      });
    else if (skill.status === "conflict" || skill.status === "unavailable")
      items.push({ ...skill, action: "none" as const });
    else items.push(common.fixSkill("codex", skill));
    for (const name of [CREATOR_SKILL, ...selected]) {
      const item = common.skillItem("codex", name);
      items.push(
        blocking || item.status === "unavailable" || item.status === "conflict"
          ? { ...item, action: "none" }
          : item.status === "ok"
            ? { ...item, action: "skipped" }
            : common.fixSkill("codex", item, name),
      );
    }
    return {
      blocking,
      report: {
        agent: "codex",
        overall: "ok",
        version,
        items,
        next_steps: [],
      },
    };
  }

  async function autoFixItem(item: SetupItem): Promise<SetupItem | null> {
    if (item.key === "codex_ps_shim") {
      const liveShim = await psShimCheck();
      if (liveShim && liveShim.status === "outdated") return fixPsShim(liveShim);
    }
    return null;
  }

  return { check, install, autoFixItem };
}
