import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface RexCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export type RexCommandRunner = (
  args: string[],
  options?: { stdin?: string; timeoutMs?: number },
) => Promise<RexCommandResult>;

export type ParentPidReader = (pid: number) => Promise<number | null>;

export type RexDeliverOutcome =
  | { status: "injected"; blockId: string; sessionId: string }
  | { status: "rejected"; reason: string }
  | { status: "unknown"; error: string };

export interface AgyRexDeliverer {
  deliver(input: { holderPids: number[]; text: string }): Promise<RexDeliverOutcome>;
}

const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const BORDER_LINE_RE = /^[─━═-]{10,}$/;
const PROMPT_PLACEHOLDER_RE =
  /^(?:Auto mode:|Plan mode:|Accept edits|Type your message|Ask anything|Message Antigravity)/i;
const BLOCKING_TUI_PATTERNS: { re: RegExp; reason: string }[] = [
  {
    re: /Do you trust the contents of this project\?|Yes, I trust this folder/i,
    reason:
      "目标 Rex 终端正处于工作区信任确认弹窗，为避免误确认已拒绝通过 Rex 注入；请先在原终端完成确认后再试",
  },
  {
    re: /↑\/↓\s*Navigate\s*·\s*enter\s*Confirm|Allow once|Always allow|Approve this tool/i,
    reason:
      "目标 Rex 终端正处于交互选择或权限审批弹窗，为避免误操作已拒绝通过 Rex 注入；请先在原终端处理后再试",
  },
  {
    re: /\besc to cancel\b/i,
    reason:
      "目标 Rex 终端中的 Antigravity CLI 正在运行任务（底部显示 esc to cancel），为避免打断执行已拒绝通过 Rex 注入；请等待本轮结束后再试",
  },
];

function defaultExistsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function resolveRexCommand({
  cliPath,
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsFile = defaultExistsFile,
}: {
  cliPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  existsFile?: (path: string) => boolean;
} = {}): { command: string; found: boolean } {
  const paths = platform === "win32" ? win32 : posix;
  const exeName = platform === "win32" ? "rex.exe" : "rex";
  const specified = cliPath ?? env.DSH_REX_BIN?.trim();
  if (specified) return { command: specified, found: existsFile(specified) };

  const rexBinDir = env.REX_BIN_DIR?.trim();
  if (rexBinDir) {
    const candidate = paths.join(rexBinDir, exeName);
    if (existsFile(candidate)) return { command: candidate, found: true };
  }

  const pathEntry =
    Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const separator = platform === "win32" ? ";" : ":";
  for (const rawDir of pathEntry.split(separator).filter(Boolean)) {
    const dir = rawDir.replace(/^"(.*)"$/, "$1");
    const candidate = paths.join(dir, exeName);
    if (existsFile(candidate)) return { command: candidate, found: true };
  }

  const fallbacks =
    platform === "darwin"
      ? [
          posix.join(
            homeDir,
            "Library",
            "Application Support",
            "com.superlogical.rex",
            "RexServer",
            "Versions",
            "Current",
            "Rex Server.app",
            "Contents",
            "MacOS",
            "rex",
          ),
          "/Applications/Rex.app/Contents/MacOS/rex",
          posix.join(homeDir, ".local", "bin", "rex"),
          "/opt/homebrew/bin/rex",
          "/usr/local/bin/rex",
        ]
      : platform === "win32"
        ? []
        : [posix.join(homeDir, ".local", "bin", "rex"), "/usr/local/bin/rex", "/usr/bin/rex"];

  for (const candidate of fallbacks) {
    if (existsFile(candidate)) return { command: candidate, found: true };
  }
  return { command: exeName, found: false };
}

export function validateRexTerminalText(
  text: string,
): { ok: true; text: string } | { ok: false; reason: string } {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.trim()) {
    return { ok: false, reason: "消息内容不能为空" };
  }
  if (DISALLOWED_CONTROL_RE.test(normalized)) {
    return {
      ok: false,
      reason:
        "消息包含 ESC 或不可见控制字符，为防止终端转义注入已拒绝通过 Rex 发送；请移除控制字符或退出原 CLI 会话后改用默认续发",
    };
  }
  return { ok: true, text: normalized };
}

// 检查 Antigravity CLI 终端截图是否处于安全可接收输入的空闲提示符状态。
export function assessAgyTuiCapture(
  capture: string,
): { ready: true } | { ready: false; reason: string } {
  const lines = capture
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd());
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  const tail = nonEmpty.slice(-20);
  const tailText = tail.join("\n");

  for (const check of BLOCKING_TUI_PATTERNS) {
    if (check.re.test(tailText)) {
      return { ready: false, reason: check.reason };
    }
  }

  const footerIdx = tail.findLastIndex((line) => /\?\s*for shortcuts/i.test(line));
  if (footerIdx < 0) {
    return {
      ready: false,
      reason:
        "目标 Rex 终端当前未显示 Antigravity CLI 空闲输入提示符（可能仍在启动、处于子命令界面或运行中），为避免误输入已拒绝通过 Rex 投递",
    };
  }

  // 在底部状态栏之上的边框区域检查输入行（`> ...`），确保没有用户尚未发送的草稿。
  const aboveFooter = tail.slice(0, footerIdx);
  let promptLine: string | null = null;
  let bottomBorderIdx = -1;
  for (let i = aboveFooter.length - 1; i >= 0; i--) {
    if (BORDER_LINE_RE.test(aboveFooter[i]!.trim())) {
      bottomBorderIdx = i;
      break;
    }
  }
  if (bottomBorderIdx > 0) {
    let topBorderIdx = -1;
    for (let i = bottomBorderIdx - 1; i >= 0; i--) {
      if (BORDER_LINE_RE.test(aboveFooter[i]!.trim())) {
        topBorderIdx = i;
        break;
      }
    }
    const boxLines =
      topBorderIdx >= 0
        ? aboveFooter.slice(topBorderIdx + 1, bottomBorderIdx)
        : aboveFooter.slice(Math.max(0, bottomBorderIdx - 3), bottomBorderIdx);
    const trimmedBox = boxLines.map((line) => line.trim()).filter(Boolean);
    if (trimmedBox.length > 1) {
      return {
        ready: false,
        reason:
          "目标 Rex 终端输入框中已有未发送的多行草稿，为避免覆盖或误发用户输入已拒绝通过 Rex 投递",
      };
    }
    promptLine = trimmedBox[0] ?? null;
  } else {
    promptLine = aboveFooter.findLast((line) => line.trim().startsWith(">"))?.trim() ?? null;
  }

  if (!promptLine || !promptLine.startsWith(">")) {
    return {
      ready: false,
      reason:
        "未在目标 Rex 终端底部检测到 Antigravity CLI 空闲输入框，为避免误输入已拒绝通过 Rex 投递",
    };
  }

  const promptContent = promptLine.slice(1).trim();
  if (promptContent && !PROMPT_PLACEHOLDER_RE.test(promptContent)) {
    return {
      ready: false,
      reason:
        "目标 Rex 终端输入框中已有未发送内容，为避免覆盖或误发用户草稿已拒绝通过 Rex 投递",
    };
  }

  return { ready: true };
}

function defaultRunProcess(
  command: string,
  args: string[],
  { stdin, timeoutMs = 8_000 }: { stdin?: string; timeoutMs?: number } = {},
): Promise<RexCommandResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: [stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });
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
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 1024 * 1024) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 256 * 1024) stderr += chunk;
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timedOut, error: error.message });
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    if (stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdin, "utf8");
    }
  });
}

async function defaultReadParentPid(pid: number): Promise<number | null> {
  if (process.platform === "win32") return null;
  const res = await defaultRunProcess("ps", ["-o", "ppid=", "-p", String(pid)], {
    timeoutMs: 2_000,
  });
  if (res.code !== 0 || res.error || res.timedOut) return null;
  const parent = Number(res.stdout.trim());
  return Number.isSafeInteger(parent) && parent > 1 ? parent : null;
}

export async function findMatchingRexBlock({
  holderPids,
  runRex,
  readParentPid = defaultReadParentPid,
}: {
  holderPids: number[];
  runRex: RexCommandRunner;
  readParentPid?: ParentPidReader;
}): Promise<
  | { status: "matched"; blockId: string; sessionId: string }
  | { status: "unavailable" | "not_found" | "ambiguous"; reason: string }
> {
  const ls = await runRex(["ls", "--autostart=false", "--json"], { timeoutMs: 5_000 });
  if (ls.error || ls.timedOut || ls.code !== 0) {
    const detail = (ls.error || ls.stderr.trim() || ls.stdout.trim()).slice(0, 200);
    return {
      status: "unavailable",
      reason: `Rex 服务未在线或无法连接${detail ? `（${detail}）` : ""}，无法通过 --rex 向已打开的 Antigravity CLI 会话投递；严禁并发 resume，请先退出原 CLI 终端后再续发`,
    };
  }

  let sessions: { session_id?: string }[] = [];
  try {
    const parsed = JSON.parse(ls.stdout) as { sessions?: { session_id?: string }[] };
    sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  } catch {
    return {
      status: "unavailable",
      reason: "无法解析 Rex 会话列表输出，已取消通过 Rex 投递",
    };
  }

  // 为所有持有进程收集祖先 PID 链（最多 8 层），兼容在 bash -c 等包装子 shell 中启动 agy 的场景。
  const pidChains = new Set<number>(holderPids);
  for (const pid of holderPids) {
    let cursor = pid;
    for (let depth = 0; depth < 8; depth++) {
      const parent = await readParentPid(cursor);
      if (!parent || pidChains.has(parent)) break;
      pidChains.add(parent);
      cursor = parent;
    }
  }

  const matched: { blockId: string; sessionId: string; direct: boolean }[] = [];
  const seenBlocks = new Set<string>();
  for (const session of sessions) {
    const sessionId = typeof session.session_id === "string" ? session.session_id.trim() : "";
    if (!sessionId) continue;
    const blockList = await runRex(
      ["block", "ls", "-s", sessionId, "--autostart=false", "--json"],
      { timeoutMs: 5_000 },
    );
    if (blockList.error || blockList.timedOut || blockList.code !== 0) continue;
    let blocks: { block_id?: string; creator_name?: string }[] = [];
    try {
      const parsed = JSON.parse(blockList.stdout) as {
        blocks?: { block_id?: string; creator_name?: string }[];
      };
      blocks = Array.isArray(parsed.blocks) ? parsed.blocks : [];
    } catch {
      continue;
    }

    for (const block of blocks) {
      const blockId = typeof block.block_id === "string" ? block.block_id.trim() : "";
      if (!blockId || seenBlocks.has(blockId)) continue;
      if (block.creator_name && block.creator_name !== "com.superlogical.terminal") continue;
      seenBlocks.add(blockId);

      const procRes = await runRex(
        ["block", "call", "-b", blockId, "--autostart=false", "process", "{}"],
        { timeoutMs: 4_000 },
      );
      if (procRes.error || procRes.timedOut || procRes.code !== 0) continue;
      let proc: {
        foreground?: { pid?: number } | null;
        child?: { pid?: number } | null;
      };
      try {
        proc = JSON.parse(procRes.stdout) as typeof proc;
      } catch {
        continue;
      }
      const fgPid = typeof proc.foreground?.pid === "number" ? proc.foreground.pid : null;
      const childPid = typeof proc.child?.pid === "number" ? proc.child.pid : null;
      const direct =
        (fgPid !== null && holderPids.includes(fgPid)) ||
        (childPid !== null && holderPids.includes(childPid));
      const inTree =
        direct ||
        (fgPid !== null && pidChains.has(fgPid)) ||
        (childPid !== null && pidChains.has(childPid));
      if (inTree) {
        matched.push({ blockId, sessionId, direct });
      }
    }
  }

  const preferred = matched.some((item) => item.direct)
    ? matched.filter((item) => item.direct)
    : matched;

  if (preferred.length === 0) {
    return {
      status: "not_found",
      reason: `未在 Rex 终端中找到持有该 Antigravity CLI 会话（PID ${holderPids.join(", ")}）的面板（可能运行在其他终端中）；严禁并发 resume，请在 Rex 终端中打开该会话或先退出原 CLI 终端后再续发`,
    };
  }
  if (preferred.length > 1) {
    return {
      status: "ambiguous",
      reason: `在 Rex 中匹配到多个候选终端面板（${preferred.map((m) => m.blockId).join(", ")}），拒绝猜测投递目标`,
    };
  }
  return {
    status: "matched",
    blockId: preferred[0]!.blockId,
    sessionId: preferred[0]!.sessionId,
  };
}

export function createAgyRexDeliverer({
  cliPath,
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsFile = defaultExistsFile,
  runRex,
  readParentPid = defaultReadParentPid,
  enterDelayMs = 250,
}: {
  cliPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  existsFile?: (path: string) => boolean;
  runRex?: RexCommandRunner;
  readParentPid?: ParentPidReader;
  enterDelayMs?: number;
} = {}): AgyRexDeliverer {
  const execRex: RexCommandRunner =
    runRex ??
    ((args, opts) => {
      const resolved = resolveRexCommand({ cliPath, env, platform, homeDir, existsFile });
      if (!resolved.found) {
        return Promise.resolve({
          code: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          error: "未检测到 rex 可执行文件",
        });
      }
      return defaultRunProcess(resolved.command, args, opts);
    });

  return {
    async deliver({ holderPids, text }): Promise<RexDeliverOutcome> {
      if (!runRex) {
        const resolved = resolveRexCommand({ cliPath, env, platform, homeDir, existsFile });
        if (!resolved.found) {
          return {
            status: "rejected",
            reason:
              "未检测到可用的 rex CLI，无法通过 --rex 向已打开的 Antigravity CLI 会话投递；严禁并发 resume，请安装配置 Rex 或先退出原 CLI 终端后再续发",
          };
        }
      }

      const validated = validateRexTerminalText(text);
      if (!validated.ok) return { status: "rejected", reason: validated.reason };

      const target = await findMatchingRexBlock({
        holderPids,
        runRex: execRex,
        readParentPid,
      });
      if (target.status !== "matched") {
        return { status: "rejected", reason: target.reason };
      }

      const captured = await execRex(
        ["capture", "-b", target.blockId, "--autostart=false", "--trim"],
        { timeoutMs: 5_000 },
      );
      if (captured.error || captured.timedOut || captured.code !== 0) {
        const detail = (captured.error || captured.stderr.trim()).slice(0, 200);
        return {
          status: "rejected",
          reason: `无法读取目标 Rex 终端当前屏幕状态${detail ? `（${detail}）` : ""}，为避免误输入已拒绝投递`,
        };
      }

      const assessment = assessAgyTuiCapture(captured.stdout);
      if (!assessment.ready) {
        return { status: "rejected", reason: assessment.reason };
      }

      // 使用 Bracketed Paste（ESC[200~ ... ESC[201~）确保多行消息整体粘贴到单条提示词中，再发送回车提交。
      const payload = `\x1b[200~${validated.text}\x1b[201~`;
      const sent = await execRex(
        ["send", "-b", target.blockId, "--autostart=false"],
        { stdin: payload, timeoutMs: 8_000 },
      );
      if (sent.error || sent.timedOut || sent.code !== 0) {
        const detail = (sent.error || sent.stderr.trim() || `退出码 ${sent.code}`).slice(0, 200);
        return {
          status: "unknown",
          error: `向 Rex 终端面板 ${target.blockId} 写入消息时结果不明（${detail}）；请检查原终端是否已收到输入，不要更换 request_id 重发`,
        };
      }

      if (enterDelayMs > 0) await sleep(enterDelayMs);

      const enter = await execRex(
        ["send-key", "-b", target.blockId, "--autostart=false", "enter"],
        { timeoutMs: 5_000 },
      );
      if (enter.error || enter.timedOut || enter.code !== 0) {
        const detail = (enter.error || enter.stderr.trim() || `退出码 ${enter.code}`).slice(0, 200);
        return {
          status: "unknown",
          error: `消息已写入 Rex 终端面板 ${target.blockId}，但发送回车键结果不明（${detail}）；请检查原终端后再确认，不要更换 request_id 重发`,
        };
      }

      return {
        status: "injected",
        blockId: target.blockId,
        sessionId: target.sessionId,
      };
    },
  };
}
