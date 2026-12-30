import { spawn } from "node:child_process";
import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import {
  DOUBAO_CLI_INSTALL_CMD,
  DOUBAO_CLI_LOGIN_CMD,
  resolveDoubaoCliCommand,
  resolveDoubaoSkillsDir,
} from "../../adapters/doubao/cli-paths.js";
import { inspectDoubaoCliAuth } from "../../adapters/doubao/cli-runner.js";
import type { DoubaoAccessView } from "../team-relay/types.js";
import type { SetupCommon } from "./common.js";
import {
  CREATOR_SKILL,
  type SetupDoubaoCliLoginResult,
  type SetupDoubaoCliStatus,
  type SetupItem,
  type SetupReport,
} from "./types.js";

function spawnDetached(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

export async function defaultLaunchDoubaoCliLogin(
  platform: NodeJS.Platform = process.platform,
  command = DOUBAO_CLI_LOGIN_CMD,
): Promise<SetupDoubaoCliLoginResult> {
  if (platform === "darwin") {
    const escaped = command.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    const ok = await spawnDetached("osascript", [
      "-e",
      `tell application "Terminal" to do script "${escaped}"`,
      "-e",
      'tell application "Terminal" to activate',
    ]);
    if (ok) {
      return {
        launched: true,
        command,
        message: "已在系统终端启动 doubao login，请使用豆包 App 扫码完成后点击「重新检测」",
      };
    }
  } else if (platform === "win32") {
    const ok = await spawnDetached("cmd.exe", [
      "/c",
      "start",
      "",
      "cmd.exe",
      "/k",
      command,
    ]);
    if (ok) {
      return {
        launched: true,
        command,
        message: "已在新命令行窗口启动 doubao login，请扫码完成后点击「重新检测」",
      };
    }
  }
  return {
    launched: false,
    command,
    message: `无法自动拉起终端窗口；请复制并在终端中手动执行 ${command} 完成扫码登录，完成后点击「重新检测」`,
  };
}

export function doubaoCliStatusToAccessView(
  cli: SetupDoubaoCliStatus,
): DoubaoAccessView {
  if (!cli.installed || cli.state === "not_installed") {
    return {
      state: "unavailable",
      message: cli.message,
    };
  }
  if (cli.state === "connected") {
    return {
      state: "connected",
      message: cli.message,
    };
  }
  if (cli.state === "expired") {
    return {
      state: "expired",
      message: cli.message,
    };
  }
  if (cli.state === "signed_out") {
    return {
      state: "signed_out",
      message: cli.message,
    };
  }
  return {
    state: "unavailable",
    message: cli.message,
  };
}

export function createDoubaoCliSetupProvider({
  common,
  doubaoCliRunner,
  hasCustomRunner,
  launchLogin,
  homeDir,
  env,
  platform,
  existsFile,
  log,
}: {
  common: SetupCommon;
  doubaoCliRunner: ClaudeRunner;
  hasCustomRunner?: boolean;
  launchLogin?: () => Promise<SetupDoubaoCliLoginResult>;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
  log: (text: string) => void;
}) {
  const skillsDir = resolveDoubaoSkillsDir({ env, homeDir, platform });

  async function inspectCliStatus(): Promise<SetupDoubaoCliStatus> {
    const auth = await inspectDoubaoCliAuth(
      async (args, opts) => {
        const result = await doubaoCliRunner(args, opts);
        log(
          `doubao ${args.join(" ")} → 退出码 ${result.code}${result.timedOut ? "（超时）" : ""}\n${(result.stdout + result.stderr).trim().slice(0, 1200)}`,
        );
        return result;
      },
      { env, homeDir, platform, existsFile },
      { timeoutMs: 15_000, skipPathCheck: hasCustomRunner === true },
    );
    return {
      installed: auth.installed,
      version: auth.version,
      command: auth.command,
      state: auth.state,
      user_id: auth.user_id,
      device_id: auth.device_id,
      message: auth.message,
      install_command: DOUBAO_CLI_INSTALL_CMD,
      login_command: DOUBAO_CLI_LOGIN_CMD,
      skills_dir: skillsDir,
    };
  }

  async function check(
    selected: string[] = [],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const cli = await inspectCliStatus();
    const items: SetupItem[] = [];
    const cliItem: SetupItem = cli.installed
      ? {
          key: "doubao_cli",
          status: "ok",
          message: cli.version
            ? `豆包 CLI ${cli.version}${cli.command ? `（${cli.command}）` : ""}`
            : "已检测到本地 doubao CLI",
        }
      : {
          key: "doubao_cli",
          status: "unavailable",
          message: cli.message,
        };
    items.push(cliItem);

    const authItem: SetupItem =
      !cli.installed
        ? {
            key: "doubao_cli_auth",
            status: "missing",
            message: `安装 doubao CLI 后请先在终端运行 ${DOUBAO_CLI_LOGIN_CMD} 完成扫码登录（与网页版登录态独立）`,
          }
        : cli.state === "connected"
          ? {
              key: "doubao_cli_auth",
              status: "ok",
              message: cli.device_id
                ? `${cli.message} · 设备 ID：${cli.device_id}`
                : cli.message,
            }
          : cli.state === "expired"
            ? {
                key: "doubao_cli_auth",
                status: "outdated",
                message: cli.message,
              }
            : cli.state === "signed_out"
              ? {
                  key: "doubao_cli_auth",
                  status: "missing",
                  message: cli.message,
                }
              : {
                  key: "doubao_cli_auth",
                  status: "unavailable",
                  message: cli.message,
                };
    items.push(authItem);

    const server = common.pushServerItem();
    if (server) items.push(server);
    items.push(
      common.notificationItem(),
      common.skillItem("doubao"),
      common.creatorItem("doubao"),
    );
    items.push(
      ...selected
        .filter((name) => name !== "doubao-notify")
        .map((name) => common.skillItem("doubao", name)),
    );

    const nextSteps: string[] = [];
    if (!cli.installed) {
      nextSteps.push(
        `在「配置 → 豆包」点击「下载安装 CLI」，或在终端执行 ${DOUBAO_CLI_INSTALL_CMD}，随后运行 ${DOUBAO_CLI_LOGIN_CMD} 完成扫码登录并点击「重新检测」`,
      );
    } else if (cli.state === "signed_out" || cli.state === "expired") {
      nextSteps.push(
        `首次安装豆包 CLI 后需要完成扫码登录（与网页版 Cookie 登录态独立）：请在终端运行 ${DOUBAO_CLI_LOGIN_CMD}（若终端二维码变形可使用 doubao login --qr=small 或 doubao login --qr=png），扫码完成后点击「重新检测」`,
      );
    }

    const blocking = !cli.installed;
    return {
      blocking,
      report: {
        agent: "doubao",
        overall: "ok",
        version: cli.version,
        items,
        doubao_cli: cli,
        doubao_auth: doubaoCliStatusToAccessView(cli),
        next_steps: nextSteps,
      },
    };
  }

  async function install(
    selected: string[],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const { report, blocking } = await check(selected);
    const fixed: SetupItem[] = [];
    for (const item of report.items) {
      if (item.status === "ok") fixed.push({ ...item, action: "skipped" });
      else if (item.status === "conflict" || item.status === "unavailable")
        fixed.push({ ...item, action: "none" });
      else if (item.key === "notification")
        fixed.push(common.fixNotification(item));
      else if (item.key === "skill") fixed.push(common.fixSkill("doubao", item));
      else if (
        item.key === CREATOR_SKILL ||
        (selected.includes(item.key) && item.key !== "doubao-notify")
      )
        fixed.push(common.fixSkill("doubao", item, item.key));
      else fixed.push({ ...item, action: "none" });
    }
    report.items = fixed;
    return { report, blocking };
  }

  async function launchCliLogin(): Promise<SetupDoubaoCliLoginResult> {
    if (launchLogin) return launchLogin();
    const resolved = resolveDoubaoCliCommand({
      env,
      homeDir,
      platform,
      existsFile,
    });
    if (!resolved.found) {
      return {
        launched: false,
        command: DOUBAO_CLI_LOGIN_CMD,
        message: `未检测到本地 doubao CLI；请先安装 ${DOUBAO_CLI_INSTALL_CMD}，再执行 ${DOUBAO_CLI_LOGIN_CMD}`,
      };
    }
    return defaultLaunchDoubaoCliLogin(platform, DOUBAO_CLI_LOGIN_CMD);
  }

  return {
    check,
    install,
    inspectCliStatus,
    launchCliLogin,
    skillsDir,
  };
}
