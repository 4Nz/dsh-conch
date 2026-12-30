import { spawn } from "node:child_process";
import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { AdapterError } from "../types.js";
import type {
  AgentAdapter,
  ReceiveProbeResult,
  RunPromptResult,
  RuntimeStatus,
  SendResult,
  SessionCursor,
  SessionInfo,
  Snapshot,
  StartVisibleSessionResult,
} from "../types.js";
import type { ClaudeRunner } from "../claude/runner.js";
import type { AgyBridgeService } from "../../services/agy-bridge.js";
import {
  createCliPresenceChecker,
  type CliPresenceChecker,
  type CliSessionPresence,
} from "./cli-presence.js";
import {
  resolveAgyCommand,
  resolveAgyConfigDir,
  resolveAgyDataDirs,
  uriToFilePath,
} from "./paths.js";
import {
  agyFindPrompt,
  agyFinishedTurn,
  agyMessageProgress,
  buildAgyTranscript,
  parseAgyCompactSteps,
  parseAgyCursorStep,
  type AgyRawStep,
  type AgyTranscript,
} from "./transcript.js";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BRIDGE_OFFLINE_NOTE =
  "Antigravity 桌面桥接 Sidecar 未在线；请在 Antigravity 的 Automations 面板启用 DSH Agent Relay Bridge 后再发送（订阅与主动通知不受影响）";

export interface AgyAdapterOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dataDirs?: string[];
  configDir?: string;
  runner?: ClaudeRunner;
  presence?: CliPresenceChecker;
  bridge?: Pick<AgyBridgeService, "isOnline" | "getConversation" | "sendMessage"> &
    Partial<Pick<AgyBridgeService, "createConversation">>;
  acceptTimeoutMs?: number;
  pollIntervalMs?: number;
}

interface SummaryRecord {
  id: string;
  surface: "antigravity" | "antigravity-ide" | "antigravity-cli";
  dataDir: string;
  source: string;
  title: string | null;
  cwd: string | null;
  lastActivityAt: number | null;
  status: string;
  notFullyIdle: boolean;
  killed: boolean;
  archived: boolean;
}

function isCliMirroredSummary(record: Pick<SummaryRecord, "surface" | "source">): boolean {
  return record.surface !== "antigravity-cli" && /_CLI\b|\bCLI\b/i.test(record.source);
}

function cleanAgyChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(next)) {
    if (key.startsWith("ANTIGRAVITY_") && key !== "ANTIGRAVITY_GEMINI_DIR") {
      delete next[key];
    }
  }
  delete next.CLAUDE_CODE_SESSION_ID;
  delete next.CODEX_THREAD_ID;
  delete next.CODEX_SESSION_ID;
  delete next.HERMES_SESSION_ID;
  delete next.GROK_SESSION_ID;
  return next;
}

interface StreamJsonAcceptance {
  identityMismatch: string | null;
  userInputRef: string | null;
  resultOk: boolean;
  resultError: string | null;
}

function parseStreamJsonLine(
  line: string,
  expectedSessionId: string,
  baselineStep: number,
  state: StreamJsonAcceptance,
) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, any>;
  } catch {
    return;
  }
  const expected = expectedSessionId.toLowerCase();
  const candidates = [
    parsed.conversation_id,
    parsed.step_update?.conversation_id,
    parsed.result?.conversation_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && SESSION_ID.test(candidate)) {
      if (candidate.toLowerCase() !== expected) {
        state.identityMismatch = candidate;
      }
    }
  }
  if (
    parsed.event === "step_update" &&
    parsed.step_update?.step_type === "user_input" &&
    typeof parsed.step_update?.step_index === "number" &&
    Number.isSafeInteger(parsed.step_update.step_index) &&
    parsed.step_update.step_index > baselineStep &&
    !state.identityMismatch &&
    !state.userInputRef
  ) {
    state.userInputRef = `agy:${parsed.step_update.step_index}`;
  }
  if (parsed.event === "result" && parsed.result && typeof parsed.result === "object") {
    if (parsed.result.status === "SUCCESS") {
      state.resultOk = true;
    } else if (typeof parsed.result.status === "string" && parsed.result.status) {
      state.resultError =
        typeof parsed.result.error === "string" && parsed.result.error.trim()
          ? parsed.result.error.trim()
          : `Antigravity CLI 返回状态 ${parsed.result.status}`;
    }
  }
}

export function createAgyAdapter(options: AgyAdapterOptions = {}): AgentAdapter {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const configDir = options.configDir ?? resolveAgyConfigDir({ env, homeDir, platform });
  const surfaces = resolveAgyDataDirs({ env, homeDir, platform, dataDirs: options.dataDirs });
  const presenceChecker = options.presence ?? createCliPresenceChecker({ platform });
  const acceptTimeoutMs = options.acceptTimeoutMs ?? 35_000;
  const pollIntervalMs = options.pollIntervalMs ?? 300;
  const sending = new Map<string, Promise<unknown>>();

  function checkId(sessionId: string) {
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
      throw new AdapterError("invalid_input", "Antigravity 会话 ID 格式无效");
    }
  }

  function normalizeDirForMatch(pathValue: string): string {
    let resolvedPath = resolve(pathValue);
    try {
      // Windows 上 fs/promises.realpath 会展开 8.3 短路径，这里统一使用 native realpath 对齐。
      resolvedPath = (realpathSync.native ?? realpathSync)(resolvedPath);
    } catch {
      /* 未存在或不可 realpath 时回退 resolve 结果。 */
    }
    const trimmed = resolvedPath.replace(/[\\/]+$/, "") || resolvedPath;
    return platform === "win32" || platform === "darwin" ? trimmed.toLowerCase() : trimmed;
  }

  function findProjectByCwd(directory: string): { id: string; name: string | null } | null {
    const projectsDir = join(configDir, "projects");
    if (!existsSync(projectsDir)) return null;
    const expected = normalizeDirForMatch(directory);
    let entries: string[];
    try {
      entries = readdirSync(projectsDir).filter((name) => name.endsWith(".json"));
    } catch {
      return null;
    }
    for (const fileName of entries) {
      try {
        const parsed = JSON.parse(readFileSync(join(projectsDir, fileName), "utf8")) as {
          id?: string;
          name?: string;
          projectResources?: { resources?: { gitFolder?: { folderUri?: string }; folder?: { folderUri?: string } }[] };
        };
        if (typeof parsed.id !== "string" || !parsed.id.trim()) continue;
        const resources = parsed.projectResources?.resources;
        if (!Array.isArray(resources)) continue;
        for (const item of resources) {
          const folderPath = uriToFilePath(item?.gitFolder?.folderUri ?? item?.folder?.folderUri ?? null);
          if (folderPath && normalizeDirForMatch(folderPath) === expected) {
            return {
              id: parsed.id.trim(),
              name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : null,
            };
          }
        }
      } catch {
        /* 跳过损坏的单个项目描述文件。 */
      }
    }
    return null;
  }

  function resolveProjectCwd(projectId: string | null | undefined): string | null {
    if (!projectId || !/^[a-zA-Z0-9_-]+$/.test(projectId)) return null;
    const file = join(configDir, "projects", `${projectId}.json`);
    try {
      if (!existsSync(file)) return null;
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        projectResources?: { resources?: { gitFolder?: { folderUri?: string }; folder?: { folderUri?: string } }[] };
      };
      const first = parsed.projectResources?.resources?.[0];
      return uriToFilePath(first?.gitFolder?.folderUri ?? first?.folder?.folderUri ?? null);
    } catch {
      return null;
    }
  }

  function parseWorkspaceCwd(workspaceUris: unknown, projectId?: string | null): string | null {
    if (typeof workspaceUris === "string" && workspaceUris.trim()) {
      try {
        const list = JSON.parse(workspaceUris);
        if (Array.isArray(list) && typeof list[0] === "string") {
          const converted = uriToFilePath(list[0]);
          if (converted) return converted;
        }
      } catch {
        const direct = uriToFilePath(workspaceUris);
        if (direct) return direct;
      }
    }
    return resolveProjectCwd(projectId);
  }

  function parseDbTime(raw: unknown): number | null {
    if (typeof raw !== "string" || !raw.trim()) return null;
    let normalized = raw.trim();
    if (!normalized.includes("T")) normalized = normalized.replace(" ", "T");
    // SQLite CURRENT_TIMESTAMP 与无偏移时间按 UTC 解释，避免跨时区产生偏移。
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)) normalized += "Z";
    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? null : ms;
  }

  function readDbSummaries(
    dataDir: string,
    surface: SummaryRecord["surface"],
    filterId?: string,
    limit = 100,
  ): SummaryRecord[] {
    const dbPath = join(dataDir, "conversation_summaries.db");
    if (!existsSync(dbPath)) return [];
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const hasFts = Boolean(
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE name='conversations_fts'")
          .get(),
      );
      const columns = new Set(
        (
          db.prepare("PRAGMA table_info(conversation_summaries)").all() as { name?: string }[]
        )
          .map((col) => col.name)
          .filter((name): name is string => typeof name === "string"),
      );
      const sourceSelect = columns.has("source") ? "source" : "'' AS source";
      const rows = (
        filterId
          ? db
              .prepare(
                `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, ${sourceSelect}, project_id, parent_conversation_id, nesting_depth, not_fully_idle, killed
                 FROM conversation_summaries WHERE conversation_id = ?`,
              )
              .all(filterId)
          : db
              .prepare(
                `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, ${sourceSelect}, project_id, parent_conversation_id, nesting_depth, not_fully_idle, killed
                 FROM conversation_summaries
                 WHERE parent_conversation_id = '' AND nesting_depth = 0
                 ORDER BY last_modified_time DESC LIMIT ?`,
              )
              .all(Math.max(limit * 2, 100))
      ) as Record<string, unknown>[];

      const archivedIds = new Set<string>();
      if (hasFts && rows.length > 0) {
        const checkArchived = db.prepare(
          "SELECT archived FROM conversations_fts WHERE conversation_id = ? LIMIT 1",
        );
        for (const row of rows) {
          const id = String(row.conversation_id ?? "");
          if (!id) continue;
          try {
            const fts = checkArchived.get(id) as { archived?: number | string } | undefined;
            if (fts && Number(fts.archived) === 1) archivedIds.add(id);
          } catch {
            /* FTS 不可用时保守视为未归档。 */
          }
        }
      }

      const records: SummaryRecord[] = [];
      for (const row of rows) {
        const id = String(row.conversation_id ?? "").toLowerCase();
        if (!SESSION_ID.test(id)) continue;
        if (!filterId && (row.parent_conversation_id || Number(row.nesting_depth ?? 0) > 0)) continue;
        const titleRaw =
          (typeof row.title === "string" && row.title.trim()) ||
          (typeof row.preview === "string" && row.preview.trim()) ||
          null;
        records.push({
          id,
          surface,
          dataDir,
          source: typeof row.source === "string" ? row.source : "",
          title: titleRaw,
          cwd: parseWorkspaceCwd(row.workspace_uris, typeof row.project_id === "string" ? row.project_id : null),
          lastActivityAt: parseDbTime(row.last_modified_time),
          status: typeof row.status === "string" ? row.status : "",
          notFullyIdle: Boolean(row.not_fully_idle),
          killed: Boolean(row.killed),
          archived: archivedIds.has(String(row.conversation_id ?? "")),
        });
      }
      return records;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (/no such (table|column)/i.test(detail)) {
        throw new AdapterError(
          "schema_incompatible",
          `检测到本机 Antigravity 会话索引表结构已变更，请升级插件后重试（${detail}）`,
        );
      }
      throw new AdapterError(
        "unavailable",
        `无法读取 Antigravity 会话索引：${detail}`,
      );
    } finally {
      db?.close();
    }
  }

  async function findBrainTranscript(
    dataDir: string,
    sessionId: string,
  ): Promise<{ compactPath: string; fullPath: string; mtimeMs: number; size: number } | null> {
    const logsDir = join(dataDir, "brain", sessionId, ".system_generated", "logs");
    const compactPath = join(logsDir, "transcript.jsonl");
    try {
      const info = await stat(compactPath);
      if (!info.isFile()) return null;
      return {
        compactPath,
        fullPath: join(logsDir, "transcript_full.jsonl"),
        mtimeMs: info.mtimeMs,
        size: info.size,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw new AdapterError(
        "unavailable",
        `无法访问 Antigravity 会话记录：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function loadFullSteps(
    fullPath: string,
    neededSteps: Set<number>,
  ): Promise<Map<number, AgyRawStep> | null> {
    if (neededSteps.size === 0 || !existsSync(fullPath)) return null;
    const fullByStep = new Map<number, AgyRawStep>();
    const stream = createReadStream(fullPath, { encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let item: AgyRawStep;
        try {
          item = JSON.parse(line) as AgyRawStep;
        } catch {
          continue;
        }
        if (typeof item.step_index === "number" && neededSteps.has(item.step_index)) {
          fullByStep.set(item.step_index, item);
          if (fullByStep.size === neededSteps.size) break;
        }
      }
    } catch {
      return fullByStep.size > 0 ? fullByStep : null;
    } finally {
      rl.close();
      stream.destroy();
    }
    return fullByStep;
  }

  async function loadTranscript(dataDir: string, sessionId: string): Promise<AgyTranscript | null> {
    const files = await findBrainTranscript(dataDir, sessionId);
    if (!files) return null;
    try {
      const compact = await readFile(files.compactPath, "utf8");
      const { records, truncatedSteps } = parseAgyCompactSteps(compact);
      const fullByStep =
        truncatedSteps.size > 0 ? await loadFullSteps(files.fullPath, truncatedSteps) : null;
      return buildAgyTranscript(records, fullByStep);
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw new AdapterError(
        "unavailable",
        `无法读取 Antigravity 会话记录：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function locateSession(sessionId: string): Promise<{
    summary: SummaryRecord | null;
    transcript: AgyTranscript | null;
    surface: SummaryRecord["surface"];
    dataDir: string;
  } | null> {
    const normalized = sessionId.toLowerCase();
    const candidates: {
      summary: SummaryRecord | null;
      transcript: AgyTranscript | null;
      surface: SummaryRecord["surface"];
      dataDir: string;
      score: number;
    }[] = [];

    // 扫描全部运行面：Antigravity 2.0 桌面库会镜像 CLI 摘要行（source=CORTEX_TRAJECTORY_SOURCE_CLI），
    // 须优先命中真正持有 transcript.jsonl 或 presence 锁的权威运行面。
    for (const { dir, surface } of surfaces) {
      const dbMatch =
        readDbSummaries(dir, surface, sessionId, 1)[0] ??
        (normalized !== sessionId ? readDbSummaries(dir, surface, normalized, 1)[0] : undefined) ??
        null;
      const transcript =
        (await loadTranscript(dir, sessionId)) ??
        (normalized !== sessionId ? await loadTranscript(dir, normalized) : null);
      const hasPresenceLock =
        surface === "antigravity-cli" &&
        existsSync(join(dir, "presence", `${normalized}.lock`));
      if (!dbMatch && !transcript && !hasPresenceLock) continue;
      const mirrored = Boolean(dbMatch && isCliMirroredSummary(dbMatch));
      const score =
        (transcript ? 100 : 0) +
        (hasPresenceLock ? 40 : 0) +
        (dbMatch && !mirrored ? 20 : 0) +
        (surface === "antigravity-cli" ? 5 : 0);
      candidates.push({ summary: dbMatch, transcript, surface, dataDir: dir, score });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0]!;

    // 若仅在桌面库看到 CLI 镜像摘要行，仍归类为 CLI 会话并指向 CLI 数据目录，避免误走桌面 Sidecar。
    if (best.summary && isCliMirroredSummary(best.summary)) {
      const cliDir =
        surfaces.find((item) => item.surface === "antigravity-cli")?.dir ?? best.dataDir;
      return {
        summary: { ...best.summary, surface: "antigravity-cli", dataDir: cliDir },
        transcript: best.transcript,
        surface: "antigravity-cli",
        dataDir: cliDir,
      };
    }

    return {
      summary: best.summary,
      transcript: best.transcript,
      surface: best.surface,
      dataDir: best.dataDir,
    };
  }

  function formatHolderPids(pids: number[]): string {
    return pids.length > 0 ? `（PID ${pids.join(", ")}）` : "";
  }

  function isDbBusy(summary: SummaryRecord | null): boolean {
    return Boolean(
      summary && (summary.status === "CASCADE_RUN_STATUS_RUNNING" || summary.notFullyIdle),
    );
  }

  function sendPermission(
    surface: SummaryRecord["surface"],
    bridgeOnline: boolean,
    cliPresence?: CliSessionPresence | null,
    dbBusy = false,
  ): {
    send_allowed: boolean;
    send_reason?: string;
  } {
    if (surface === "antigravity-cli") {
      if (cliPresence?.state === "unknown") {
        return {
          send_allowed: false,
          send_reason: `无法确认 Antigravity CLI 会话锁状态（${cliPresence.detail ?? "锁检查失败"}），为避免并发 resume 已禁止默认续发`,
        };
      }
      if (cliPresence?.state === "held" || dbBusy) {
        const pidNote = formatHolderPids(cliPresence?.holderPids ?? []);
        return {
          send_allowed: false,
          send_reason: dbBusy
            ? `目标 Antigravity CLI 会话正在运行或被终端持有${pidNote}；Antigravity CLI 当前不支持向已打开的终端会话直接推送，严禁并发 resume，请等待本轮结束并退出原 CLI 终端后再续发`
            : `目标 Antigravity CLI 会话正被终端进程持有${pidNote}；Antigravity CLI 当前未运行 Sidecar 桥接且无官方跨进程推送接口，严禁并发执行 agy --conversation resume，请先退出原 CLI 终端后再续发`,
        };
      }
      const cli = resolveAgyCommand({ env, homeDir, platform });
      return cli.found || Boolean(options.runner)
        ? { send_allowed: true }
        : { send_allowed: false, send_reason: "未检测到可用的 agy CLI，无法续发已退出的 CLI 会话" };
    }
    return bridgeOnline
      ? { send_allowed: true }
      : { send_allowed: false, send_reason: BRIDGE_OFFLINE_NOTE };
  }

  function deriveHistoricalRuntime(summary: SummaryRecord | null): RuntimeStatus {
    if (!summary) return "unknown";
    if (summary.status === "CASCADE_RUN_STATUS_RUNNING" || summary.notFullyIdle) return "busy";
    if (summary.status === "CASCADE_RUN_STATUS_IDLE" && !summary.notFullyIdle) return "idle";
    return "unknown";
  }

  async function resumeExitedCliSession(
    located: { summary: SummaryRecord | null; dataDir: string },
    sessionId: string,
    baselineStep: number,
    text: string,
  ): Promise<SendResult> {
    const cliArgs = ["--conversation", sessionId, "--output-format", "stream-json", "-p", text];
    const cwd =
      located.summary?.cwd && existsSync(located.summary.cwd)
        ? located.summary.cwd
        : undefined;

    // 注入测试 runner 时走同步回调，并同样校验 stream-json 原会话 ID 与落盘证据。
    if (options.runner) {
      const child = options.runner(cliArgs, { cwd }).then(
        (result) => ({ result }),
        (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
      );
      const deadline = Date.now() + acceptTimeoutMs;
      const state: { exited: Awaited<typeof child> | null } = { exited: null };
      void child.then((res) => {
        state.exited = res;
      });
      let lastStatKey = "";
      while (true) {
        const files = await findBrainTranscript(located.dataDir, sessionId).catch(() => null);
        const statKey = files ? `${files.mtimeMs}:${files.size}` : "";
        if (statKey && statKey !== lastStatKey) {
          lastStatKey = statKey;
          const latest = await loadTranscript(located.dataDir, sessionId).catch(() => null);
          const ref = latest ? agyFindPrompt(latest, baselineStep, text) : null;
          if (ref) return { status: "sent", external_ref: ref };
        }
        if (state.exited) {
          if ("error" in state.exited) {
            return { status: "failed", error: `无法执行 agy：${state.exited.error}` };
          }
          const { code, stdout, stderr } = state.exited.result;
          const streamState: StreamJsonAcceptance = {
            identityMismatch: null,
            userInputRef: null,
            resultOk: false,
            resultError: null,
          };
          for (const line of stdout.split(/\r?\n/)) {
            parseStreamJsonLine(line, sessionId, baselineStep, streamState);
          }
          if (streamState.identityMismatch) {
            return {
              status: "failed",
              error: `agy --conversation 返回了不匹配的会话 ID（期望 ${sessionId}，实际 ${streamState.identityMismatch}），未确认写入原会话`,
            };
          }
          const afterExitTranscript = await loadTranscript(located.dataDir, sessionId).catch(() => null);
          const finalRef = afterExitTranscript
            ? agyFindPrompt(afterExitTranscript, baselineStep, text)
            : null;
          if (finalRef) return { status: "sent", external_ref: finalRef };
          if (streamState.userInputRef && code === 0) {
            return { status: "sent", external_ref: streamState.userInputRef };
          }
          if (code !== 0) {
            return {
              status: "failed",
              error: (
                streamState.resultError ||
                stderr.trim() ||
                stdout.trim() ||
                `退出码 ${code}`
              ).slice(0, 500),
            };
          }
          return {
            status: "sent",
            external_ref: streamState.userInputRef ?? `agy-after:${baselineStep}`,
          };
        }
        if (Date.now() >= deadline) {
          return {
            status: "unknown",
            error: "等待 Antigravity CLI 确认接收消息超时，结果未知；请核对原会话记录，不要更换 request_id 重发",
          };
        }
        await sleep(pollIntervalMs);
      }
    }

    const resolved = resolveAgyCommand({ cliArgs, env, homeDir, platform });
    if (!resolved.found) {
      return { status: "rejected", reason: "未检测到可用的 agy CLI，无法续发已退出的 CLI 会话" };
    }

    const streamState: StreamJsonAcceptance = {
      identityMismatch: null,
      userInputRef: null,
      resultOk: false,
      resultError: null,
    };
    let stdoutBuf = "";
    let stderrBuf = "";
    let lineBuffer = "";
    let spawnError: string | null = null;
    let exitedCode: number | null | undefined = undefined;
    let settled = false;

    const child = spawn(resolved.command, resolved.args, {
      cwd,
      env: cleanAgyChildEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (!settled && stdoutBuf.length < 512 * 1024) stdoutBuf += chunk;
      if (settled) return;
      lineBuffer += chunk;
      let idx = lineBuffer.indexOf("\n");
      while (idx >= 0) {
        const line = lineBuffer.slice(0, idx);
        lineBuffer = lineBuffer.slice(idx + 1);
        parseStreamJsonLine(line, sessionId, baselineStep, streamState);
        idx = lineBuffer.indexOf("\n");
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (!settled && stderrBuf.length < 256 * 1024) stderrBuf += chunk;
    });
    child.once("error", (error) => {
      spawnError = error.message;
    });
    child.once("close", (code) => {
      if (!settled && lineBuffer.trim()) {
        parseStreamJsonLine(lineBuffer, sessionId, baselineStep, streamState);
        lineBuffer = "";
      }
      exitedCode = code;
    });

    const deadline = Date.now() + acceptTimeoutMs;
    let lastStatKey = "";
    while (true) {
      if (streamState.identityMismatch) {
        settled = true;
        child.unref();
        return {
          status: "failed",
          error: `agy --conversation 返回了不匹配的会话 ID（期望 ${sessionId}，实际 ${streamState.identityMismatch}），未确认写入原会话`,
        };
      }
      if (streamState.userInputRef) {
        settled = true;
        // 保持子进程在后台完成本轮回复，并继续消费管道避免 SIGPIPE。
        child.unref();
        return { status: "sent", external_ref: streamState.userInputRef };
      }
      const files = await findBrainTranscript(located.dataDir, sessionId).catch(() => null);
      const statKey = files ? `${files.mtimeMs}:${files.size}` : "";
      if (statKey && statKey !== lastStatKey) {
        lastStatKey = statKey;
        const latest = await loadTranscript(located.dataDir, sessionId).catch(() => null);
        const ref = latest ? agyFindPrompt(latest, baselineStep, text) : null;
        if (ref) {
          settled = true;
          child.unref();
          return { status: "sent", external_ref: ref };
        }
      }
      if (spawnError !== null) {
        settled = true;
        return { status: "failed", error: `无法执行 agy：${spawnError}` };
      }
      if (exitedCode !== undefined) {
        settled = true;
        const afterExitTranscript = await loadTranscript(located.dataDir, sessionId).catch(() => null);
        const finalRef = afterExitTranscript
          ? agyFindPrompt(afterExitTranscript, baselineStep, text)
          : null;
        if (finalRef) return { status: "sent", external_ref: finalRef };
        if (exitedCode !== 0) {
          return {
            status: "failed",
            error: (
              streamState.resultError ||
              stderrBuf.trim() ||
              stdoutBuf.trim() ||
              `退出码 ${exitedCode}`
            ).slice(0, 500),
          };
        }
        return {
          status: "sent",
          external_ref: streamState.userInputRef ?? `agy-after:${baselineStep}`,
        };
      }
      if (Date.now() >= deadline) {
        settled = true;
        child.unref();
        return {
          status: "unknown",
          error: "等待 Antigravity CLI 确认接收消息超时，结果未知；请核对原会话记录，不要更换 request_id 重发",
        };
      }
      await sleep(pollIntervalMs);
    }
  }

  async function send(sessionId: string, text: string): Promise<SendResult> {
    const located = await locateSession(sessionId);
    const bridgeOnline = options.bridge?.isOnline() === true;

    if (!located) {
      if (bridgeOnline && options.bridge) {
        const live = await options.bridge.getConversation(sessionId);
        if (!live || !live.found) return { status: "rejected", reason: "外部会话不存在" };
        if (live.archived) return { status: "rejected", reason: "外部会话已归档" };
        const sent = await options.bridge.sendMessage(sessionId, text);
        if (sent.status === "sent") return { status: "sent", external_ref: "agy-after:-1" };
        return sent;
      }
      return { status: "rejected", reason: "外部会话不存在" };
    }

    if (located.summary?.archived || located.summary?.killed) {
      return { status: "rejected", reason: "外部会话已归档或已关闭" };
    }

    const baselineStep = located.transcript?.maxStepIndex ?? -1;

    // 桌面与 IDE 会话保持原有 Sidecar agentapi send-message 投递路径不变。
    if (located.surface !== "antigravity-cli") {
      if (!bridgeOnline || !options.bridge) {
        return { status: "rejected", reason: BRIDGE_OFFLINE_NOTE };
      }
      const outcome = await options.bridge.sendMessage(sessionId, text, {
        preferredAppDataDir: located.dataDir,
      });
      if (outcome.status === "sent") {
        return { status: "sent", external_ref: `agy-after:${baselineStep}` };
      }
      return outcome;
    }

    // Antigravity CLI 会话：通过 presence 锁与摘要库严格区分在线持有与已退出状态，严禁对持有会话并发 resume。
    const presence = await presenceChecker.inspect(located.dataDir, sessionId);
    const busy = isDbBusy(located.summary);
    const pidNote = formatHolderPids(presence.holderPids);

    if (presence.state === "unknown") {
      return {
        status: "rejected",
        reason: `无法确认 Antigravity CLI 会话锁状态（${presence.detail ?? "锁检查失败"}），严禁并发 resume，已拒绝发送`,
      };
    }

    if (presence.state === "held" || busy) {
      return {
        status: "rejected",
        reason: busy
          ? `目标 Antigravity CLI 会话正被终端进程持有且正在运行中${pidNote}；Antigravity CLI 当前未运行 Sidecar 桥接且无官方跨进程推送接口，严禁并发 resume，请等待本轮结束并退出原 CLI 终端后再续发`
          : `目标 Antigravity CLI 会话正被终端进程持有${pidNote}；Antigravity CLI 当前未运行 Sidecar 桥接且无官方跨进程推送接口，严禁并发执行 agy --conversation resume，请先退出原 CLI 终端后再续发`,
      };
    }

    return resumeExitedCliSession(located, sessionId, baselineStep, text);
  }

  return {
    agent: "agy",
    capabilities: () => ({
      listSessions: true,
      snapshot: true,
      sendMessage: true,
      runPrompt: false,
      receiveProbe: true,
    }),

    async probeReceive(sessionId): Promise<ReceiveProbeResult> {
      checkId(sessionId);
      const checkedAt = Date.now();
      const located = await locateSession(sessionId);
      const bridgeOnline = options.bridge?.isOnline() === true;
      const surface = located?.surface ?? "antigravity";

      if (surface === "antigravity-cli") {
        if (!located) {
          return {
            status: "unready",
            method: "agy_cli_presence_probe",
            reason: "外部会话不存在",
            checked_at: checkedAt,
          };
        }
        if (located.summary?.archived || located.summary?.killed) {
          return {
            status: "unready",
            method: "agy_cli_presence_probe",
            reason: "外部会话已归档或已关闭",
            checked_at: checkedAt,
          };
        }
        const presence = await presenceChecker.inspect(located.dataDir, sessionId);
        if (presence.state === "held") {
          const holderPid = presence.holderPids[0] ?? null;
          return {
            status: "unready",
            method: "agy_cli_presence_probe",
            reason: `目标 Antigravity CLI 会话正被终端进程（PID ${holderPid ?? "未知"}）持有，严禁并发 resume`,
            hint: "请先退出该 CLI 终端后再续发，或改用桌面端会话 / 新建会话",
            process_key: holderPid ? `agy-cli:pid:${holderPid}:session:${sessionId}` : null,
            blocked: {
              message_id: "",
              reason: "busy",
              message: "CLI 会话正被终端进程持有",
              waiting_seconds: 0,
              since: checkedAt,
            },
            checked_at: checkedAt,
          };
        }
        if (presence.state === "unknown") {
          return {
            status: "uncertain",
            method: "agy_cli_presence_probe",
            reason: `无法确认 Antigravity CLI 会话持有状态（${presence.detail ?? "锁检查失败"}）`,
            hint: "为避免并发 resume 损坏会话，请先确认目标终端已退出后再发送",
            checked_at: checkedAt,
          };
        }
        if (isDbBusy(located.summary ?? null)) {
          return {
            status: "unready",
            method: "agy_cli_presence_probe",
            reason: "目标 Antigravity CLI 会话仍在运行中",
            blocked: {
              message_id: "",
              reason: "busy",
              message: "CLI 会话处理中",
              waiting_seconds: 0,
              since: checkedAt,
            },
            checked_at: checkedAt,
          };
        }
        return {
          status: "ready",
          method: "agy_cli_presence_probe",
          process_key: null,
          blocked: null,
          checked_at: checkedAt,
        };
      }

      if (!bridgeOnline || !options.bridge) {
        return {
          status: "unready",
          method: "agy_bridge_probe",
          reason: BRIDGE_OFFLINE_NOTE,
          checked_at: checkedAt,
        };
      }
      const liveMeta = await options.bridge
        .getConversation(sessionId, { preferredAppDataDir: located?.dataDir })
        .catch(() => null);
      if (!liveMeta) {
        return {
          status: "uncertain",
          method: "agy_bridge_probe",
          reason: "Antigravity Sidecar 响应超时或查询失败，无法确认桌面会话接收能力",
          checked_at: checkedAt,
        };
      }
      if (!liveMeta.found || liveMeta.archived || located?.summary?.archived || located?.summary?.killed) {
        return {
          status: "unready",
          method: "agy_bridge_probe",
          reason: "目标 Antigravity 桌面会话不存在或已归档",
          checked_at: checkedAt,
        };
      }
      return {
        status: "ready",
        method: "agy_bridge_probe",
        process_key: `agy-bridge:${sessionId}`,
        blocked: null,
        checked_at: checkedAt,
      };
    },

    async listSessions({ limit = 50 } = {}): Promise<SessionInfo[]> {
      const bridgeOnline = options.bridge?.isOnline() === true;
      const byId = new Map<string, SummaryRecord>();

      const cliSurfaceDir = surfaces.find((item) => item.surface === "antigravity-cli")?.dir ?? null;
      for (const { dir, surface } of surfaces) {
        for (const rec of readDbSummaries(dir, surface, undefined, limit)) {
          if (rec.archived || rec.killed) continue;
          const existing = byId.get(rec.id);
          if (!existing) {
            byId.set(rec.id, rec);
          } else if (isCliMirroredSummary(existing) && rec.surface === "antigravity-cli") {
            // 权威 CLI 摘要优先覆盖桌面库中的 CLI 镜像行。
            byId.set(rec.id, rec);
          }
        }
        // 兼容仅有 brain/<uuid> 目录而无摘要库的环境或测试夹具。
        const brainDir = join(dir, "brain");
        const names = await readdir(brainDir).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return [] as string[];
          throw new AdapterError("unavailable", `无法读取 Antigravity 会话目录：${error.message}`);
        });
        for (const name of names) {
          const normalized = name.toLowerCase();
          if (!SESSION_ID.test(normalized)) continue;
          const existing = byId.get(normalized);
          if (existing && !(isCliMirroredSummary(existing) && surface === "antigravity-cli")) continue;
          const files = await findBrainTranscript(dir, name);
          if (!files) continue;
          const transcript = await loadTranscript(dir, name).catch(() => null);
          const firstPrompt = transcript?.entries.find((e) => e.kind === "user")?.text ?? null;
          byId.set(normalized, {
            id: normalized,
            surface,
            dataDir: dir,
            source: existing?.source ?? "",
            title: existing?.title ?? (firstPrompt ? firstPrompt.slice(0, 80) : null),
            cwd: existing?.cwd ?? null,
            lastActivityAt: existing?.lastActivityAt ?? transcript?.last_activity_at ?? Math.floor(files.mtimeMs),
            status: existing?.status ?? "",
            notFullyIdle: existing?.notFullyIdle ?? false,
            killed: false,
            archived: false,
          });
        }
      }

      // 仅存在于桌面库镜像行的 CLI 会话也归类为 antigravity-cli，避免误判为桌面会话。
      if (cliSurfaceDir) {
        for (const [id, rec] of byId) {
          if (isCliMirroredSummary(rec)) {
            byId.set(id, { ...rec, surface: "antigravity-cli", dataDir: cliSurfaceDir });
          }
        }
      }

      const sorted = [...byId.values()]
        .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
        .slice(0, limit);

      const cliIdsByDir = new Map<string, string[]>();
      for (const rec of sorted) {
        if (rec.surface !== "antigravity-cli") continue;
        const list = cliIdsByDir.get(rec.dataDir) ?? [];
        list.push(rec.id);
        cliIdsByDir.set(rec.dataDir, list);
      }
      const cliPresenceById = new Map<string, CliSessionPresence>();
      for (const [dir, ids] of cliIdsByDir) {
        const inspected = await presenceChecker.inspectMany(dir, ids);
        for (const [id, presence] of inspected) cliPresenceById.set(id, presence);
      }

      return sorted.map((rec) => {
        const cliPresence = rec.surface === "antigravity-cli" ? cliPresenceById.get(rec.id) : null;
        const busy = isDbBusy(rec);
        const perm = sendPermission(rec.surface, bridgeOnline, cliPresence, busy);
        const held =
          rec.surface !== "antigravity-cli"
            ? bridgeOnline
            : cliPresence?.state === "held" || busy;
        return {
          id: rec.id,
          title: rec.title,
          cwd: rec.cwd,
          last_activity_at: rec.lastActivityAt,
          runtime: deriveHistoricalRuntime(rec),
          held,
          ...perm,
        };
      });
    },

    async incremental(sessionId, baseline = null) {
      checkId(sessionId);
      const located = await locateSession(sessionId);
      if (!located || located.summary?.archived || located.summary?.killed) {
        return { closed: true, events: [], cursor: baseline, has_more: false };
      }
      if (!located.transcript) {
        return {
          closed: false,
          title: located.summary?.title ?? null,
          events: [],
          cursor: baseline,
          has_more: false,
        };
      }
      const baselineStep = parseAgyCursorStep(baseline);
      if (baseline && baselineStep === null) {
        throw new AdapterError("unavailable", "Antigravity 增量游标格式无效，请查阅后重新关注");
      }
      if (baselineStep !== null && located.transcript.maxStepIndex < baselineStep) {
        throw new AdapterError("unavailable", "增量基线已丢失，无法保证完整读取；请查阅并重新关注");
      }
      const remaining =
        baselineStep === null
          ? located.transcript.entries
          : located.transcript.entries.filter((e) => e.stepIndex > baselineStep);
      const slice = remaining.slice(0, 200);
      const hasMore = remaining.length > slice.length;
      const nextCursor: SessionCursor | null = hasMore
        ? { uuid: slice.at(-1)!.uuid, timestamp: slice.at(-1)!.time }
        : (located.transcript.cursor ?? baseline);

      return {
        closed: false,
        title: located.summary?.title ?? null,
        events: slice
          .filter((e) => e.text.trim().length > 0)
          .map((e) => ({
            id: e.uuid,
            kind: e.kind,
            text: e.text,
            cursor: { uuid: e.uuid, timestamp: e.time },
          })),
        cursor: nextCursor,
        has_more: hasMore,
      };
    },

    async snapshot(sessionId, baseline = null): Promise<Snapshot> {
      checkId(sessionId);
      const located = await locateSession(sessionId);
      const bridgeOnline = options.bridge?.isOnline() === true;
      const liveMeta =
        bridgeOnline && options.bridge && (!located || located.surface !== "antigravity-cli")
          ? await options.bridge
              .getConversation(sessionId, { preferredAppDataDir: located?.dataDir })
              .catch(() => null)
          : null;

      if (liveMeta?.found === false && !located) {
        return {
          closed: true,
          title: null,
          cwd: null,
          cursor: null,
          last_activity_at: null,
          runtime: "unknown",
          held: false,
          runtime_error: null,
          check_error: null,
          finished_turn: null,
          last_reply: null,
        };
      }

      if (!located && !liveMeta?.found) {
        return {
          closed: true,
          title: null,
          cwd: null,
          cursor: null,
          last_activity_at: null,
          runtime: "unknown",
          held: false,
          runtime_error: null,
          check_error: null,
          finished_turn: null,
          last_reply: null,
        };
      }

      if (located?.summary?.archived || located?.summary?.killed || liveMeta?.archived) {
        return {
          closed: true,
          title: liveMeta?.title ?? located?.summary?.title ?? null,
          cwd: located?.summary?.cwd ?? null,
          cursor: null,
          last_activity_at: located?.summary?.lastActivityAt ?? null,
          runtime: "unknown",
          held: false,
          runtime_error: null,
          check_error: null,
          finished_turn: null,
          last_reply: null,
        };
      }

      const surface = located?.surface ?? "antigravity";
      let runtime: RuntimeStatus = deriveHistoricalRuntime(located?.summary ?? null);
      let runtimeSource: "agy_bridge" | "agy_history_reader" = "agy_history_reader";
      if (liveMeta?.found && liveMeta.runState) {
        runtimeSource = "agy_bridge";
        runtime =
          liveMeta.runState === "RUN_STATE_RUNNING" || liveMeta.runState === "RUN_STATE_CANCELLING"
            ? "busy"
            : liveMeta.runState === "RUN_STATE_IDLE"
              ? "idle"
              : "unknown";
      }

      const transcript = located?.transcript ?? null;
      const finished = runtime === "busy" || !transcript ? null : agyFinishedTurn(transcript, baseline);
      const cliPresence =
        surface === "antigravity-cli" && located
          ? await presenceChecker.inspect(located.dataDir, sessionId)
          : null;
      const cliBusy = surface === "antigravity-cli" && isDbBusy(located?.summary ?? null);
      const perm = sendPermission(surface, bridgeOnline, cliPresence, cliBusy);
      const held =
        surface !== "antigravity-cli"
          ? bridgeOnline
          : cliPresence?.state === "held" || cliBusy;
      const liveTime = liveMeta?.updateTime ? Date.parse(liveMeta.updateTime) : NaN;
      const lastActivity =
        transcript?.last_activity_at ??
        (!Number.isNaN(liveTime) ? liveTime : null) ??
        located?.summary?.lastActivityAt ??
        null;

      return {
        closed: false,
        title:
          liveMeta?.title ??
          located?.summary?.title ??
          (liveMeta?.summary ? liveMeta.summary.slice(0, 80) : null),
        cwd: located?.summary?.cwd ?? resolveProjectCwd(liveMeta?.projectId ?? null),
        cursor: transcript?.cursor ?? baseline ?? null,
        last_activity_at: lastActivity,
        runtime,
        held,
        runtime_error: null,
        runtime_note:
          runtimeSource === "agy_bridge"
            ? "运行状态来自在线 Antigravity 桌面桥接 Sidecar。"
            : surface === "antigravity-cli"
              ? cliPresence?.state === "held"
                ? `当前 Antigravity CLI 会话正被终端进程持有${formatHolderPids(cliPresence.holderPids)}；Antigravity CLI 暂不支持向已打开终端会话推送且禁止并发 resume，需先退出终端后再续发。`
                : cliPresence?.state === "unknown"
                  ? `无法确认 Antigravity CLI 会话锁状态（${cliPresence.detail ?? "锁检查失败"}）；为避免并发 resume 默认拒绝发送。`
                  : "当前 Antigravity CLI 会话已退出，可通过 agy --conversation 续发原会话；历史进展来自本地 transcript.jsonl。"
              : "当前通过本机历史记录只读观测；未连接桌面桥接 Sidecar 时实时运行状态可能为 unknown，不影响订阅与通知。",
        status_context: {
          runtime_source: runtimeSource,
          turn_status_source: "persisted_history",
          turn_status_scope: "historical",
          note:
            runtimeSource === "agy_bridge"
              ? "运行状态由在线 Sidecar 查询宿主 ConversationService，历史回复来自本地 transcript.jsonl。"
              : surface === "antigravity-cli"
                ? "Antigravity CLI 会话持有状态来自 presence 文件锁与摘要库，历史回复来自本地 transcript.jsonl。"
                : "未启用桌面桥接 Sidecar 时仅从本地只读索引与 transcript.jsonl 读取历史进展。",
        },
        ...perm,
        check_error: null,
        finished_turn: finished,
        last_reply: transcript?.last_reply ?? null,
      };
    },

    async messageProgress(sessionId, message_) {
      checkId(sessionId);
      const located = await locateSession(sessionId);
      if (!located || !located.transcript) {
        return {
          status: "unknown",
          turn_id: null,
          reply: null,
          truncated: false,
          note: "目标 Antigravity 会话记录不存在或尚未落盘",
        };
      }
      return agyMessageProgress(located.transcript, message_);
    },

    async startVisibleSession({ cwd, content }): Promise<StartVisibleSessionResult> {
      if (typeof cwd !== "string" || !isAbsolute(cwd)) {
        throw new AdapterError("invalid_input", "工作目录必须为绝对路径");
      }
      if (typeof content !== "string" || !content.trim()) {
        throw new AdapterError("invalid_input", "消息内容不能为空");
      }
      let directory: string;
      try {
        directory = await realpath(cwd);
        if (!(await stat(directory)).isDirectory()) throw new Error();
      } catch {
        throw new AdapterError("invalid_input", "工作目录不存在或不可访问");
      }
      if (options.bridge?.isOnline() !== true || !options.bridge.createConversation) {
        return { status: "rejected", reason: BRIDGE_OFFLINE_NOTE };
      }
      const matchedProject = findProjectByCwd(directory);
      const desktopSurfaceDir = surfaces.find((item) => item.surface === "antigravity")?.dir ?? null;
      const outcome = await options.bridge.createConversation(
        {
          projectId: matchedProject?.id ?? null,
          prompt: content,
        },
        { preferredAppDataDir: desktopSurfaceDir },
      );
      if (outcome.status === "started") {
        return {
          status: "started",
          session_id: outcome.conversation_id,
          external_ref: "agy-after:-1",
          project_name: matchedProject?.name ?? null,
        };
      }
      return outcome;
    },

    async sendMessage(sessionId, text) {
      checkId(sessionId);
      if (typeof text !== "string" || !text.trim()) {
        throw new AdapterError("invalid_input", "消息内容不能为空");
      }
      const previous = sending.get(sessionId) ?? Promise.resolve();
      const current = previous.then(() => send(sessionId, text));
      const settled = current.catch(() => undefined);
      sending.set(sessionId, settled);
      void settled.then(() => {
        if (sending.get(sessionId) === settled) sending.delete(sessionId);
      });
      return current;
    },

    async runPrompt(): Promise<RunPromptResult> {
      return {
        status: "rejected",
        reason: "Antigravity 通知 Skill 由「Conch 海螺 → 配置」直接写入 ~/.gemini/config/skills，无需启动模型执行提示词",
      };
    },
  };
}
