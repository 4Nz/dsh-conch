import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

export interface CliSessionPresence {
  state: "held" | "exited" | "unknown";
  holderPids: number[];
  lockPath: string;
  detail?: string;
}

export interface CliPresenceChecker {
  inspect(dataDir: string, sessionId: string): Promise<CliSessionPresence>;
  inspectMany(
    dataDir: string,
    sessionIds: string[],
  ): Promise<Map<string, CliSessionPresence>>;
}

export interface CommandOutput {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export type PresenceCommandRunner = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<CommandOutput>;

function defaultRunCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<CommandOutput> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* 忽略结束异常 */
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 512 * 1024) stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 256 * 1024) stderr += chunk;
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: null,
        stdout,
        stderr,
        timedOut,
        error: error.message,
      });
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

// 解析 `lsof -F pn -- <lockPaths...>` 输出，按锁文件名（小写 `<uuid>.lock`）归并持有进程 PID。
export function parseLsofPnOutput(
  stdout: string,
  excludePid = process.pid,
): Map<string, number[]> {
  const byLockName = new Map<string, Set<number>>();
  let currentPid: number | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const prefix = line[0];
    const value = line.slice(1);
    if (prefix === "p") {
      const pid = Number(value);
      currentPid = Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    } else if (prefix === "n" && currentPid !== null && currentPid !== excludePid) {
      const lockName = basename(value).toLowerCase();
      if (!lockName.endsWith(".lock")) continue;
      let pids = byLockName.get(lockName);
      if (!pids) {
        pids = new Set<number>();
        byLockName.set(lockName, pids);
      }
      pids.add(currentPid);
    }
  }
  const result = new Map<string, number[]>();
  for (const [lockName, pids] of byLockName) {
    result.set(lockName, [...pids].sort((a, b) => a - b));
  }
  return result;
}

export function createCliPresenceChecker({
  platform = process.platform,
  runCommand = defaultRunCommand,
  fileExists = existsSync,
  timeoutMs = 3_000,
  excludePid = process.pid,
}: {
  platform?: NodeJS.Platform;
  runCommand?: PresenceCommandRunner;
  fileExists?: (path: string) => boolean;
  timeoutMs?: number;
  excludePid?: number;
} = {}): CliPresenceChecker {
  async function inspectWindowsLock(lockPath: string): Promise<CliSessionPresence> {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "try {",
      "  $s = [System.IO.File]::Open($args[0], [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)",
      "  $s.Close()",
      "  Write-Output 'UNLOCKED'",
      "} catch [System.IO.IOException] {",
      "  Write-Output 'LOCKED'",
      "} catch {",
      "  Write-Output ('ERROR:' + $_.Exception.Message)",
      "}",
    ].join("; ");
    const res = await runCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script, lockPath],
      timeoutMs,
    );
    if (res.error || res.timedOut) {
      return {
        state: "unknown",
        holderPids: [],
        lockPath,
        detail: res.timedOut ? "检查 Windows 会话锁超时" : res.error || "无法执行锁检查",
      };
    }
    const line = res.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
    if (line === "UNLOCKED") return { state: "exited", holderPids: [], lockPath };
    if (line === "LOCKED") {
      return {
        state: "held",
        holderPids: [],
        lockPath,
        detail: "目标 CLI 会话锁正被进程持有",
      };
    }
    return {
      state: "unknown",
      holderPids: [],
      lockPath,
      detail: line || res.stderr.trim() || `锁检查返回退出码 ${res.code}`,
    };
  }

  async function inspectManyPosix(
    dataDir: string,
    targets: { id: string; lockName: string; lockPath: string }[],
  ): Promise<Map<string, CliSessionPresence>> {
    const result = new Map<string, CliSessionPresence>();
    const chunkSize = 80;
    for (let i = 0; i < targets.length; i += chunkSize) {
      const batch = targets.slice(i, i + chunkSize);
      const res = await runCommand(
        "lsof",
        ["-F", "pn", "--", ...batch.map((item) => item.lockPath)],
        timeoutMs,
      );
      if (res.error || res.timedOut) {
        const detail = res.timedOut
          ? "执行 lsof 检查会话锁超时"
          : `无法执行 lsof 检查会话锁：${res.error}`;
        for (const item of batch) {
          result.set(item.id, { state: "unknown", holderPids: [], lockPath: item.lockPath, detail });
        }
        continue;
      }
      // lsof 对未打开的文件通常以退出码 1 且空 stdout/stderr 返回；有 stderr 报错时保守按 unknown 处理。
      if (res.code !== 0 && !(res.code === 1 && !res.stdout.trim() && !res.stderr.trim())) {
        const detail = (res.stderr.trim() || res.stdout.trim() || `lsof 退出码 ${res.code}`).slice(0, 200);
        for (const item of batch) {
          result.set(item.id, { state: "unknown", holderPids: [], lockPath: item.lockPath, detail });
        }
        continue;
      }
      const holders = parseLsofPnOutput(res.stdout, excludePid);
      for (const item of batch) {
        const pids = holders.get(item.lockName) ?? [];
        result.set(
          item.id,
          pids.length > 0
            ? { state: "held", holderPids: pids, lockPath: item.lockPath }
            : { state: "exited", holderPids: [], lockPath: item.lockPath },
        );
      }
    }
    return result;
  }

  async function inspectMany(
    dataDir: string,
    sessionIds: string[],
  ): Promise<Map<string, CliSessionPresence>> {
    const result = new Map<string, CliSessionPresence>();
    const existing: { id: string; lockName: string; lockPath: string }[] = [];
    for (const rawId of sessionIds) {
      const id = rawId.toLowerCase();
      if (result.has(id)) continue;
      const lockName = `${id}.lock`;
      const lockPath = join(dataDir, "presence", lockName);
      if (!fileExists(lockPath)) {
        result.set(id, { state: "exited", holderPids: [], lockPath });
        continue;
      }
      existing.push({ id, lockName, lockPath });
    }
    if (existing.length === 0) return result;
    if (platform === "win32") {
      for (const item of existing) {
        result.set(item.id, await inspectWindowsLock(item.lockPath));
      }
      return result;
    }
    const posixResult = await inspectManyPosix(dataDir, existing);
    for (const [id, presence] of posixResult) result.set(id, presence);
    return result;
  }

  return {
    async inspect(dataDir: string, sessionId: string): Promise<CliSessionPresence> {
      const normalized = sessionId.toLowerCase();
      const map = await inspectMany(dataDir, [normalized]);
      return (
        map.get(normalized) ?? {
          state: "exited",
          holderPids: [],
          lockPath: join(dataDir, "presence", `${normalized}.lock`),
        }
      );
    },
    inspectMany,
  };
}
