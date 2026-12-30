import { posix, win32 } from "node:path";
import { createResolvedRunner, type ClaudeRunner } from "../../adapters/claude/runner.js";
import { resolveDoubaoCliCommand, type DoubaoCliPathOptions } from "../../adapters/doubao/cli-paths.js";
import { parseDoubaoVersion } from "../../adapters/doubao/cli-runner.js";
import { resolveNpmInvocation } from "../codex-cli-setup.js";
import type { DoubaoInstallProgress } from "../../adapters/doubao/mode-types.js";

function installFailure(output: string): string {
  if (/用户数据环境变量配置/.test(output))
    return "用户目录与系统配置不一致，请检查 HOME 或 LOCALAPPDATA 后重试。";
  if (/EACCES|EPERM|permission denied/i.test(output))
    return "没有写入权限。请将 npm 全局目录设为当前用户可写的目录后重试。";
  if (/EBADPLATFORM|不支持的平台/i.test(output))
    return "当前系统或 Node.js 架构不受豆包 CLI 支持，可切换到云端网页模式。";
  if (/ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|fetch failed|curl: \(/i.test(output))
    return "下载失败，请检查网络和 npm 源后重试。";
  if (/运行锁|正在运行|ELOCKED/.test(output))
    return "豆包 CLI 正在运行，请等待任务结束并退出 CLI 后重试。";
  return "安装失败，请在终端执行下方命令查看详情。";
}

// 一个宿主只允许一个安装任务。只回传阶段和固定提示，不暴露 npm 输出或环境变量。
export function createDoubaoCliInstaller(options: DoubaoCliPathOptions & {
  runCli: ClaudeRunner;
  includeStandardFallbacks: boolean;
  invalidate: () => void;
}) {
  const { platform = process.platform, env = process.env } = options;
  const paths = platform === "win32" ? win32 : posix;
  let stage: DoubaoInstallProgress["stage"] = "idle";
  let message = "";
  let startedAt = 0;
  let downloadPercent: number | undefined;
  const running = () => stage === "checking" || stage === "installing" || stage === "verifying";
  function status(): DoubaoInstallProgress {
    return {
      stage, message,
      elapsed: running() ? Math.floor((Date.now() - startedAt) / 1000) : 0,
      ...(stage === "installing" && downloadPercent !== undefined ? { downloadPercent } : {}),
    };
  }
  function fail(reason: string) {
    stage = "failed";
    message = reason;
  }

  async function install() {
    const local = resolveDoubaoCliCommand(options);
    if (!local.found) {
      if (env.DSH_DOUBAO_BIN?.trim())
        return fail("DSH_DOUBAO_BIN 指定的文件不存在，请修正路径后重新检测。");
      const npm = resolveNpmInvocation(options);
      if (!npm) return fail("未找到 npm，请先安装 Node.js 18 或更高版本（含 npm）后重试。");
      const key = Object.keys(env).find(k => k.toLowerCase() === "path") ?? "PATH";
      const npmEnv = { ...env, [key]: [paths.dirname(npm.command), env[key]].filter(Boolean).join(paths.delimiter) };
      const runNpm = createResolvedRunner(args => ({
        command: npm.command, args: [...npm.prefixArgs, ...args],
      }));
      const prefix = await runNpm(["prefix", "-g"], { env: npmEnv, timeoutMs: 10_000 });
      const root = prefix.stdout.trim();
      if (prefix.code !== 0 || prefix.timedOut || !paths.isAbsolute(root))
        return fail("无法读取 npm 全局目录，请检查 Node.js 和 npm 配置。");
      const bin = platform === "win32" ? paths.join(root, "doubao.cmd") : paths.join(root, "bin", "doubao");
      if (resolveDoubaoCliCommand({ ...options, cliPath: bin }).found)
        return fail("npm 全局目录中已有豆包 CLI，请将其命令目录加入 PATH 后重新检测。");

      stage = "installing";
      // 官方安装脚本通过 curl 输出带回车的进度行。缓存命中或格式变化时仅展示阶段。
      let tail = "\n";
      const result = await runNpm(["install", "-g", "@bytedance/doubao-cli", "--foreground-scripts"], {
        env: npmEnv, timeoutMs: 600_000,
        onStderr(chunk) {
          const lines = tail + chunk;
          for (const match of lines.matchAll(/[\r\n] *[0-9]{1,3} +[0-9.]+[kMGT]? +([0-9]{1,3}) +/g)) {
            const percent = Number(match[1]);
            if (percent <= 100) downloadPercent = percent;
          }
          tail = lines.slice(-100);
        },
      });
      if (result.timedOut) return fail("安装超时，请检查网络并重新检测 CLI 状态。");
      if (result.code !== 0) return fail(installFailure(result.stderr + result.stdout));
    }

    stage = "verifying";
    const version = await options.runCli(["--version"], { timeoutMs: 15_000 }).catch(() => null);
    if (!version || version.code !== 0 || version.timedOut || !parseDoubaoVersion(version.stdout + "\n" + version.stderr))
      return fail("未能验证豆包 CLI。请在终端运行 doubao --version，并确认 npm 全局命令目录已加入 PATH。");
    stage = "done";
  }

  return {
    status,
    start() {
      if (!running()) {
        stage = "checking";
        message = "";
        startedAt = Date.now();
        downloadPercent = undefined;
        void install().catch(() => fail("无法执行 npm，请检查 Node.js 和 npm 后重试。"))
          .finally(options.invalidate);
      }
      return status();
    },
    running,
  };
}
