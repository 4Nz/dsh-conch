import { watch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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
} from "../types.js";
import type { ListClaudeAgents } from "../../services/claude-channel.js";
import { createRunner, type ClaudeRunner, type RunResult } from "./runner.js";
import {
  findPrompt,
  finishedTurn,
  textOf,
  type Transcript,
} from "./transcript.js";
import { TranscriptReader } from "./transcript-reader.js";

export interface ClaudeAdapterOptions {
  // 会话记录目录，默认 $CLAUDE_CONFIG_DIR/projects 或 ~/.claude/projects。
  projectsDir?: string;
  runner?: ClaudeRunner;
  // 可选共享进程查询函数（带并发合并与短缓存），减少同一轮发送中的重复 `claude agents --json`。
  listAgents?: ListClaudeAgents;
  statusTimeoutMs?: number;
  // 等待转发消息写入会话记录的最长时间，超时记为 unknown。
  acceptTimeoutMs?: number;
  pollIntervalMs?: number;
  // 开新会话执行一次性提示词的最长等待时间，超时记为 failed。
  runPromptTimeoutMs?: number;
  // 被终端持有的会话改由 channel 排队投递；未配置时按旧规则拒绝。
  channel?: {
    accept(
      sessionId: string,
    ): Promise<{ status: "queued" } | { status: "rejected"; reason: string }>;
    probeReceive?(sessionId: string): Promise<ReceiveProbeResult>;
  };
}
interface Runtime {
  runtime: RuntimeStatus;
  held: boolean;
  error: string | null;
}
const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaultProjectsDir() {
  return join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    "projects",
  );
}

// 按会话 ID 在各项目目录下查找，不按 cwd 拼路径。
async function findSessionFile(
  projectsDir: string,
  sessionId: string,
): Promise<string | null> {
  let dirs: string[];
  try {
    dirs = await readdir(projectsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new AdapterError(
      "unavailable",
      `无法读取会话目录：${message(error)}`,
    );
  }
  for (const dir of dirs) {
    const file = join(projectsDir, dir, `${sessionId}.jsonl`);
    if (await exists(file)) return file;
  }
  return null;
}

// 轻量只读监听 Claude 会话 JSONL 变更，用于队列等待时在回合写入后尽快唤醒 channel 调度。
// 使用非阻塞 persistent: false 与防抖，找不到文件或底层 watch 异常时静默退回定时轮询。
export function createClaudeSessionWatcher({
  projectsDir = defaultProjectsDir(),
  debounceMs = 150,
}: {
  projectsDir?: string;
  debounceMs?: number;
} = {}) {
  return (sessionId: string, onChange: () => void): (() => void) => {
    if (!SESSION_ID.test(sessionId)) return () => {};
    let closed = false;
    let watcher: FSWatcher | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (closed) return;
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // 忽略关闭时的平台瞬态异常。
        }
        watcher = null;
      }
    };
    void (async () => {
      const file = await findSessionFile(projectsDir, sessionId).catch(() => null);
      if (closed || !file) return;
      try {
        watcher = watch(file, { persistent: false }, () => {
          if (closed) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            timer = null;
            if (!closed) onChange();
          }, debounceMs);
          timer.unref?.();
        });
        watcher.on("error", () => {
          if (watcher) {
            try {
              watcher.close();
            } catch {
              // 忽略。
            }
            watcher = null;
          }
        });
      } catch {
        // watch 不可用时由 channel 自适应轮询兜底。
      }
    })();
    return stop;
  };
}

export function createClaudeAdapter(
  options: ClaudeAdapterOptions = {},
): AgentAdapter {
  const projectsDir = options.projectsDir ?? defaultProjectsDir();
  const run = options.runner ?? createRunner();
  const statusTimeoutMs = options.statusTimeoutMs ?? 15_000;
  const acceptTimeoutMs = options.acceptTimeoutMs ?? 120_000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const runPromptTimeoutMs = options.runPromptTimeoutMs ?? 300_000;
  // 同一会话的发送串行执行。
  const sending = new Map<string, Promise<unknown>>();

  const findFile = (sessionId: string) => findSessionFile(projectsDir, sessionId);
  async function readTranscript(file: string): Promise<Transcript> {
    try {
      return await new TranscriptReader(file).scan();
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw new AdapterError(
        "unavailable",
        `无法读取会话记录：${message(error)}`,
      );
    }
  }
  // `claude agents --json` 只列出有进程持有的会话；不在列表中表示无进程持有。
  async function runtimes(fresh = false): Promise<Map<string, Runtime> | string> {
    let list: { sessionId: string; status: string | null }[];
    if (options.listAgents) {
      const agents = await options.listAgents(fresh ? { fresh: true } : undefined);
      if (typeof agents === "string") return agents;
      list = agents;
    } else {
      let result: RunResult;
      try {
        result = await run(["agents", "--json"], { timeoutMs: statusTimeoutMs });
      } catch (error) {
        return `无法执行 claude：${message(error)}`;
      }
      if (result.timedOut) return "claude agents 超时";
      if (result.code !== 0)
        return `claude agents 退出码 ${result.code}：${result.stderr.trim().slice(0, 200)}`;
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.stdout);
      } catch {
        return "claude agents 输出无法解析";
      }
      if (!Array.isArray(parsed)) return "claude agents 输出格式未知";
      list = parsed
        .filter((item) => typeof item?.sessionId === "string")
        .map((item) => ({
          sessionId: item.sessionId as string,
          status: typeof item.status === "string" ? item.status : null,
        }));
    }
    const map = new Map<string, Runtime>();
    for (const item of list) {
      // 后台会话的 state（如 blocked）含义未验证，按未知处理。
      const runtime: RuntimeStatus =
        item.status === "busy"
          ? "busy"
          : item.status === "idle"
            ? "idle"
            : "unknown";
      map.set(item.sessionId, { runtime, held: true, error: null });
    }
    return map;
  }
  async function runtimeOf(sessionId: string, fresh = false): Promise<Runtime> {
    const all = await runtimes(fresh);
    if (typeof all === "string")
      return { runtime: "unknown", held: true, error: all };
    return all.get(sessionId) ?? { runtime: "idle", held: false, error: null };
  }

  async function send(sessionId: string, text: string, visibleOnly = false): Promise<SendResult> {
    const file = await findFile(sessionId);
    if (!file) return { status: "rejected", reason: "会话不存在" };
    let state = await runtimeOf(sessionId, visibleOnly);
    // 被终端持有（忙碌或空闲）：不用 --resume 注入，也不必预先全量扫描历史记录，直接交给 channel 排队。
    if (!state.error && state.held && options.channel) {
      const accepted = await options.channel.accept(sessionId);
      if (accepted.status === "queued" || visibleOnly) return accepted;
      // 非 visibleOnly 场景：若 accept 实时刷新后确认终端已退出，回落到后台 --resume 路径，避免误报未启用 channel。
      state = await runtimeOf(sessionId);
      if (state.error || state.held) return accepted;
    }
    const refusal = refuse(state);
    if (refusal) return { status: "rejected", reason: refusal };
    if (visibleOnly) {
      return { status: "rejected", reason: "目标 Claude 未在终端中运行，请打开原会话并启用 channel；不使用后台 resume" };
    }
    // 仅后台 --resume 路径需要发送前扫描，取得文件身份与读至的字节偏移；之后轮询只读新增字节。
    const reader = new TranscriptReader(file);
    let before: Transcript;
    try {
      before = await reader.scan();
    } catch (error) {
      throw new AdapterError(
        "unavailable",
        `无法读取会话记录：${message(error)}`,
      );
    }
    // 扫描历史后、启动后台 --resume 前强制刷新持有状态，防止缓存过期或竞态导致向终端持有会话注入。
    const latest = await runtimeOf(sessionId, true);
    if (!latest.error && latest.held && options.channel)
      return options.channel.accept(sessionId);
    const latestRefusal = refuse(latest);
    if (latestRefusal) return { status: "rejected", reason: latestRefusal };
    const child = run(
      [
        "-p",
        "--resume",
        sessionId,
        "--permission-prompts",
        "none",
        "--output-format",
        "json",
      ],
      { cwd: before.cwd ?? undefined, input: text },
    ).then(
      (result) => ({ result }),
      (error: unknown) => ({ error: message(error) }),
    );
    // 消息写入会话记录即视为已发送，不等这一轮执行完；执行结果由订阅检查获得。
    const deadline = Date.now() + acceptTimeoutMs;
    let exited: Awaited<typeof child> | null = null;
    void child.then((x) => (exited = x));
    while (true) {
      const ref = await accepted(reader, before.cursor, text);
      if (ref) return { status: "sent", external_ref: ref };
      if (exited)
        return afterExit(exited, await accepted(reader, before.cursor, text));
      if (Date.now() >= deadline)
        return {
          status: "unknown",
          error: "等待消息写入会话记录超时，结果未知",
        };
      await sleep(pollIntervalMs);
    }
  }
  async function accepted(
    reader: TranscriptReader,
    baseline: SessionCursor | null,
    text: string,
  ) {
    try {
      return findPrompt(await reader.readMore(), baseline, text.trim());
    } catch {
      return null;
    }
  }

  // 开新会话执行一次性提示词：不 --resume，等进程退出后按退出码和 JSON 输出判定。
  async function runPrompt(
    text: string,
    { addDirs = [] }: { addDirs?: string[] } = {},
  ): Promise<RunPromptResult> {
    if (typeof text !== "string" || !text.trim())
      throw new AdapterError("invalid_input", "提示词内容不能为空");
    const result = await run(
      [
        "-p",
        text,
        "--permission-prompts",
        "none",
        "--output-format",
        "json",
        ...addDirs.flatMap((dir) => ["--add-dir", dir]),
      ],
      { timeoutMs: runPromptTimeoutMs },
    );
    if (result.timedOut)
      return { status: "failed", error: "claude -p 执行超时" };
    let output: { is_error?: boolean; result?: unknown } | null = null;
    try {
      output = JSON.parse(result.stdout);
    } catch {
      // 非 JSON 输出按原文摘要处理。
    }
    if (output?.is_error === true || result.code !== 0) {
      const detail =
        typeof output?.result === "string"
          ? output.result
          : result.stderr.trim() || `退出码 ${result.code}`;
      return { status: "failed", error: detail.slice(0, 500) };
    }
    const text_ =
      typeof output?.result === "string" ? output.result : result.stdout.trim();
    return { status: "completed", output: text_ ? text_.slice(0, 2000) : null };
  }

  return {
    agent: "claude",
    capabilities: () => ({
      listSessions: true,
      snapshot: true,
      sendMessage: true,
      runPrompt: true,
      receiveProbe: true,
    }),
    async probeReceive(sessionId, probeOptions): Promise<ReceiveProbeResult> {
      checkId(sessionId);
      const checkedAt = Date.now();
      const file = await findFile(sessionId);
      if (!file) {
        return {
          status: "unready",
          method: "claude_session_check",
          reason: "外部会话不存在",
          checked_at: checkedAt,
        };
      }
      const state = await runtimeOf(sessionId, probeOptions?.fresh !== false);
      if (state.error) {
        return {
          status: "uncertain",
          method: "claude_runtime_check",
          reason: `无法确认会话状态：${state.error}`,
          checked_at: checkedAt,
        };
      }
      if (state.held) {
        if (options.channel?.probeReceive) {
          return options.channel.probeReceive(sessionId);
        }
        return {
          status: "unready",
          method: "claude_channel_probe",
          reason: "会话已被终端进程持有且未配置 Agent Relay channel",
          hint: "请先在「Conch 海螺 → 配置 → Claude Code」完成 Claude channel 安装，或退出终端后再由后台 resume",
          checked_at: checkedAt,
        };
      }
      if (probeOptions?.visibleOnly) {
        return {
          status: "unready",
          method: "claude_runtime_check",
          reason:
            "目标 Claude 未在终端中运行，请先在可见终端用 claude --resume <会话 ID> 打开并启用 channel；不使用后台 resume",
          checked_at: checkedAt,
        };
      }
      if (state.runtime === "busy") {
        return {
          status: "unready",
          method: "claude_runtime_check",
          reason: "会话处理中",
          checked_at: checkedAt,
        };
      }
      return {
        status: "ready",
        method: "claude_resume_check",
        process_key: null,
        blocked: null,
        checked_at: checkedAt,
      };
    },
    async listSessions({ limit = 50 } = {}) {
      let dirs: string[];
      try {
        dirs = await readdir(projectsDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw new AdapterError(
          "unavailable",
          `无法读取会话目录：${message(error)}`,
        );
      }
      const files: { id: string; file: string; mtime: number }[] = [];
      for (const dir of dirs) {
        let names: string[];
        try {
          names = await readdir(join(projectsDir, dir));
        } catch {
          continue;
        }
        for (const name of names) {
          const id = name.replace(/\.jsonl$/, "");
          if (id === name || !SESSION_ID.test(id)) continue;
          const file = join(projectsDir, dir, name);
          const info = await stat(file).catch(() => null);
          if (info?.isFile()) files.push({ id, file, mtime: info.mtimeMs });
        }
      }
      files.sort((a, b) => b.mtime - a.mtime);
      const all = await runtimes();
      const sessions: SessionInfo[] = [];
      for (const { id, file } of files.slice(0, limit)) {
        const transcript = await readTranscript(file).catch(() => null);
        if (!transcript) continue;
        const state =
          typeof all === "string"
            ? { runtime: "unknown" as const, held: true }
            : (all.get(id) ?? { runtime: "idle" as const, held: false });
        sessions.push({
          id,
          title: transcript.title,
          cwd: transcript.cwd,
          last_activity_at: transcript.last_activity_at,
          runtime: state.runtime,
          held: state.held,
        });
      }
      return sessions;
    },
    async incremental(sessionId, baseline = null) {
      checkId(sessionId);
      const file = await findFile(sessionId);
      if (!file)
        return { closed: true, events: [], cursor: baseline, has_more: false };
      const transcript = await readTranscript(file);
      const index = baseline
        ? transcript.entries.findIndex((e) => e.uuid === baseline.uuid)
        : -1;
      if (baseline && index < 0)
        throw new AdapterError(
          "unavailable",
          "增量基线已丢失，无法保证完整读取；请查阅并重新关注",
        );
      const remaining = transcript.entries.slice(index + 1),
        entries = remaining.slice(0, 200);
      return {
        closed: false,
        title: transcript.title,
        events: entries
          .filter((e) => textOf(e.record.message?.content))
          .map((e) => ({
            id: e.uuid,
            kind: e.record.type ?? "unknown",
            text: textOf(e.record.message?.content)!,
            cursor: { uuid: e.uuid, timestamp: e.time },
          })),
        cursor: entries.length
          ? { uuid: entries.at(-1)!.uuid, timestamp: entries.at(-1)!.time }
          : baseline,
        has_more: remaining.length > entries.length,
      };
    },
    async snapshot(
      sessionId,
      baseline = null,
      snapshotOptions?: { incremental?: boolean; fresh?: boolean },
    ): Promise<Snapshot> {
      checkId(sessionId);
      const file = await findFile(sessionId);
      if (!file)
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
      const [transcript, state] = await Promise.all([
        readTranscript(file),
        runtimeOf(sessionId, snapshotOptions?.fresh === true),
      ]);
      // 仍在处理时不判定结束，避免把工具调用间隙的 end_turn 当成完成。
      const finished =
        state.runtime === "busy" ? null : finishedTurn(transcript, baseline);
      return {
        closed: false,
        title: transcript.title,
        cwd: transcript.cwd,
        cursor: transcript.cursor,
        last_activity_at: transcript.last_activity_at,
        runtime: state.runtime,
        held: state.held,
        runtime_error: state.error,
        check_error: state.error,
        finished_turn: finished,
        last_reply: transcript.last_reply,
      };
    },
    async messageProgress(sessionId, message_) {
      if (!SESSION_ID.test(sessionId)) throw new AdapterError("invalid_input", "Claude 会话 ID 格式无效");
      const file = await findFile(sessionId);
      if (!file) return { status: "unknown", turn_id: null, reply: null, truncated: false, note: "目标会话记录不存在或不可读取" };
      const transcript = await readTranscript(file);
      const channel = message_.external_ref?.startsWith("channel:") === true;
      const matches = transcript.entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => {
        if (entry.record.type !== "user") return false;
        const content = textOf(entry.record.message?.content);
        return channel ? content?.startsWith(`<channel source="agent-relay" msg_id="${message_.message_id}">`)
          : entry.uuid === message_.external_ref || (!entry.record.isMeta && entry.time >= message_.created_at && content?.trim() === message_.content.trim());
      });
      const note = "只读会话记录；轮次结束不等于业务完成，没有回复不证明任务未执行。";
      if (matches.length !== 1) return { status: matches.length ? "unknown" : "not_observed", turn_id: null, reply: null, truncated: false,
        note: matches.length ? "匹配多个用户消息，无法唯一关联本次任务" : note };
      const match = matches[0]!;
      let last: (typeof transcript.entries)[number] | undefined;
      let reply: string | null = null;
      for (const entry of transcript.entries.slice(match.index + 1)) {
        const text = textOf(entry.record.message?.content);
        // 工具结果不是新用户任务；新的 channel 或真实用户正文终止本次范围。
        if (entry.record.type === "user" && text && (!entry.record.isMeta || text.startsWith('<channel '))) break;
        if (entry.record.type !== "assistant") continue;
        last = entry;
        if (text) reply = text;
        if (entry.record.isApiErrorMessage || entry.record.message?.stop_reason === "end_turn") break;
      }
      return { status: last?.record.isApiErrorMessage ? "failed" : last?.record.message?.stop_reason === "end_turn" ? "completed" : "observed",
        turn_id: match.entry.uuid, reply: reply?.slice(0, 16000) ?? null, truncated: (reply?.length ?? 0) > 16000, note };
    },
    async sendMessage(sessionId, text, sendOptions) {
      checkId(sessionId);
      if (typeof text !== "string" || !text.trim())
        throw new AdapterError("invalid_input", "消息内容不能为空");
      const previous = sending.get(sessionId) ?? Promise.resolve();
      const current = previous.then(() => send(sessionId, text, sendOptions?.visibleOnly));
      const settled = current.catch(() => undefined);
      sending.set(sessionId, settled);
      void settled.then(() => {
        if (sending.get(sessionId) === settled) sending.delete(sessionId);
      });
      return current;
    },
    async runPrompt(text, options) {
      return runPrompt(text, options);
    },
  };
}

function refuse(state: Runtime): string | null {
  if (state.error) return `无法确认会话状态：${state.error}`;
  if (state.runtime === "busy") return "会话处理中";
  if (state.held) return "会话已被其他进程持有（如开着的终端）";
  return null;
}
// 进程已退出但会话记录中没有这条消息：正常退出且报错时可认定失败，其余情况结果未知。
function afterExit(
  exited: { result: RunResult } | { error: string },
  ref: string | null,
): SendResult {
  if (ref) return { status: "sent", external_ref: ref };
  if ("error" in exited)
    return { status: "failed", error: `无法执行 claude：${exited.error}` };
  const { code, stdout, stderr } = exited.result;
  let output: { is_error?: boolean; result?: unknown } | null = null;
  try {
    output = JSON.parse(stdout);
  } catch {
    // 非 JSON 输出按未知处理。
  }
  if (output?.is_error === true || code !== 0) {
    const detail =
      typeof output?.result === "string"
        ? output.result
        : stderr.trim() || `退出码 ${code}`;
    return { status: "failed", error: detail.slice(0, 500) };
  }
  return {
    status: "unknown",
    error: "claude 已退出，但会话记录中未找到该消息",
  };
}
function checkId(sessionId: string) {
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId))
    throw new AdapterError("invalid_input", "Claude 会话 ID 格式无效");
}
async function exists(file: string) {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // 仅对确实不存在返回 false；权限/IO 错误向上抛出，检查器按连续失败处理。
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new AdapterError("unavailable", `无法访问文件：${message(error)}`);
  }
}
function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
