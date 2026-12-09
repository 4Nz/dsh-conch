import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import {
  AGY_SIDECAR_DISPLAY_NAME,
  detectAgyDesktopBinary,
  resolveAgyBridgeTokenPath,
  resolveAgySidecarDir,
  resolveGeminiDir,
} from "../../adapters/agy/paths.js";
import type { AgyBridgeService } from "../agy-bridge.js";
import { agySandboxItem, type AgySandboxItem } from "../agy-sandbox.js";
import type { ChannelCredentialService } from "../credentials.js";
import type { SetupCommon } from "./common.js";
import { agySidecarConfigText } from "./templates.js";
import { CREATOR_SKILL, type SetupItem, type SetupReport } from "./types.js";

export function createAgySetupProvider({
  common,
  agyRunner,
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
}: {
  common: SetupCommon;
  agyRunner: ClaudeRunner;
  agyBridge?: Pick<AgyBridgeService, "registrations">;
  bridgeCreds: Pick<ChannelCredentialService, "reset" | "verify">;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
  resolvedNodePath: string;
  electronRunAsNode: boolean;
  agySidecarEntry: string;
  relayPort: number;
  log: (text: string) => void;
}) {
  const agySidecarFile = join(
    resolveAgySidecarDir({ env, homeDir, platform }),
    "sidecar.json",
  );
  const agyTokenPath = resolveAgyBridgeTokenPath({ env, homeDir, platform });

  async function exec(args: string[], timeoutMs = 10_000) {
    try {
      const result = await agyRunner(args, { timeoutMs });
      log(
        `agy ${args.join(" ")} → 退出码 ${result.code}${result.timedOut ? "（超时）" : ""}\n${(result.stdout + result.stderr).trim().slice(0, 2000)}`,
      );
      return result;
    } catch (error) {
      log(
        `agy ${args.join(" ")} → 无法执行：${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async function versionCheck(): Promise<{
    item: SetupItem;
    version: string | null;
  }> {
    const result = await exec(["--version"], 10_000);
    const output = result ? `${result.stdout}\n${result.stderr}` : "";
    const version =
      result?.code === 0 ? (output.match(/\d+\.\d+\.\d+/)?.[0] ?? null) : null;
    if (version) {
      return {
        version,
        item: {
          key: "agy",
          status: "ok",
          message: `Antigravity CLI ${version}`,
        },
      };
    }
    const desktopBin = detectAgyDesktopBinary({ env, homeDir, platform, existsFile });
    const gemini = resolveGeminiDir({ env, homeDir, platform });
    const hasAppData = existsFile
      ? existsFile(join(gemini, "antigravity", "installation_id"))
      : existsSync(join(gemini, "antigravity", "installation_id"));
    if (desktopBin || hasAppData) {
      return {
        version: null,
        item: {
          key: "agy",
          status: "ok",
          message:
            "已检测到 Antigravity 桌面端（未安装 agy CLI；桌面订阅、通知与桥接可用，后台 CLI 新建需安装 agy CLI）",
        },
      };
    }
    return {
      version: null,
      item: {
        key: "agy",
        status: "unavailable",
        message:
          "未检测到 Antigravity CLI（agy）或桌面端，请先安装 Google Antigravity",
      },
    };
  }

  function sidecarServerItem(): SetupItem {
    return existsSync(agySidecarEntry)
      ? {
          key: "agy_sidecar_server",
          status: "ok",
          message: "桥接 Sidecar 程序已随插件安装",
        }
      : {
          key: "agy_sidecar_server",
          status: "unavailable",
          message: "插件安装包缺少 agy-bridge 程序，请重新构建或安装插件",
        };
  }

  function sidecarItem(): SetupItem {
    const text = common.read(agySidecarFile);
    if (text === null) {
      return {
        key: "agy_sidecar",
        status: "missing",
        message: "未写入 Antigravity 桌面桥接 Sidecar 配置",
      };
    }
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return {
        key: "agy_sidecar",
        status: "conflict",
        message: `${agySidecarFile} 无法解析，请人工核对后重试`,
      };
    }
    const expected = agySidecarConfigText({
      nodePath: resolvedNodePath,
      sidecarEntry: agySidecarEntry,
      port: relayPort,
      electronRunAsNode,
    });
    if (text === expected) {
      return {
        key: "agy_sidecar",
        status: "ok",
        message: "Antigravity 桌面桥接 Sidecar 配置已就绪",
      };
    }
    const args = Array.isArray(parsed?.args) ? parsed.args : [];
    if (
      parsed?.display_name === AGY_SIDECAR_DISPLAY_NAME &&
      typeof args[0] === "string" &&
      /[\\/]agy-bridge[\\/]main\.js$/.test(args[0])
    ) {
      return {
        key: "agy_sidecar",
        status: "outdated",
        message: "桥接 Sidecar 配置指向旧路径或端口，需要更新",
      };
    }
    return {
      key: "agy_sidecar",
      status: "conflict",
      message: `${agySidecarFile} 已存在且非当前插件标准格式，未自动覆盖`,
    };
  }

  function tokenItem(): SetupItem {
    const token = common.read(agyTokenPath)?.trim();
    if (!token)
      return {
        key: "agy_credential",
        status: "missing",
        message: "未生成 Antigravity 桥接凭证",
      };
    if (!bridgeCreds.verify(token)) {
      return {
        key: "agy_credential",
        status: "outdated",
        message: "Antigravity 桥接凭证与当前宿主不一致，需要重新生成",
      };
    }
    return {
      key: "agy_credential",
      status: "ok",
      message: "Antigravity 桥接凭证已就绪",
    };
  }

  function fixSidecar(item: SetupItem): SetupItem {
    const backupPath = common.backup(agySidecarFile);
    common.write(
      agySidecarFile,
      agySidecarConfigText({
        nodePath: resolvedNodePath,
        sidecarEntry: agySidecarEntry,
        port: relayPort,
        electronRunAsNode,
      }),
    );
    return {
      ...sidecarItem(),
      action: item.status === "missing" ? "installed" : "updated",
      backup: backupPath,
    };
  }

  function fixToken(item: SetupItem): SetupItem {
    const { token } = bridgeCreds.reset();
    common.write(agyTokenPath, `${token}\n`, 0o600);
    return {
      ...tokenItem(),
      action: item.status === "missing" ? "installed" : "updated",
    };
  }

  async function check(
    selected: string[] = [],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const { item: agy, version } = await versionCheck();
    const sidecarServer = sidecarServerItem();
    const items: SetupItem[] = [agy, sidecarServer];
    const blocking = items.some((i) => i.status === "unavailable");
    const server = common.pushServerItem();
    if (server) items.push(server);
    items.push(
      common.notificationItem(),
      common.skillItem("agy"),
      common.creatorItem("agy"),
    );
    items.push(...selected.map((name) => common.skillItem("agy", name)));
    if (!blocking) items.push(sidecarItem(), tokenItem());
    const online = agyBridge?.registrations().length ?? 0;
    return {
      blocking,
      report: {
        agent: "agy",
        overall: "ok",
        version,
        items,
        sessions: { online, need_restart: [] },
        next_steps: [],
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
      else if (item.key === "agy_sidecar") fixed.push(fixSidecar(item));
      else if (item.key === "agy_credential") fixed.push(fixToken(item));
      else if (item.key === "skill") fixed.push(common.fixSkill("agy", item));
      else if (item.key === CREATOR_SKILL || selected.includes(item.key))
        fixed.push(common.fixSkill("agy", item, item.key));
      else fixed.push({ ...item, action: "none" });
    }
    report.items = fixed;
    return { report, blocking: false };
  }

  function autoFixItem(item: SetupItem): SetupItem | null {
    if (item.key === "agy_sidecar") return fixSidecar(item);
    if (item.key === "agy_credential") return fixToken(item);
    return null;
  }

  async function withSandbox(
    report: SetupReport,
    selected: string[],
    enable = false,
    revision?: string,
  ): Promise<SetupReport> {
    if (report.agent !== "agy" && !selected.includes("agy-notify")) return report;
    const path = join(
      resolveGeminiDir({ homeDir, env, platform }),
      "antigravity-cli",
      "settings.json",
    );
    const cliVersion =
      report.agent === "agy" ? report.version : (await versionCheck()).version;
    const item: AgySandboxItem = cliVersion
      ? agySandboxItem(path, enable && report.overall !== "unavailable", revision)
      : {
          key: "agy_sandbox",
          path,
          status: "unavailable",
          message: "主动新建后台会话需要安装 agy CLI",
        };
    report.agy_sandbox = item;
    if (enable) {
      report.items.push(item);
      if (item.status !== "ok" && report.overall !== "unavailable")
        report.overall = "needs_action";
      else if (item.action && report.overall === "ok") report.overall = "changed";
    }
    return report;
  }

  return { check, install, autoFixItem, withSandbox };
}
