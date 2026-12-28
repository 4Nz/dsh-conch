import { randomUUID } from "node:crypto";
import type {
  DoubaoTransport,
  DoubaoTurnAck,
  DoubaoTurnMeta,
} from "../../providers/doubao/index.js";
import { DoubaoTransportError } from "../../providers/doubao/transport.js";
import type { DoubaoSessionStore } from "../../storage/doubao-sessions.js";
import type { ClaudeRunner } from "../claude/runner.js";
import {
  AdapterError,
  type AgentAdapter,
  type MessageProgress,
  type SendResult,
  type SessionCursor,
  type SessionInfo,
  type Snapshot,
  type StartVisibleSessionResult,
} from "../types.js";
import { createDoubaoCliEngine } from "./cli-adapter.js";
import {
  createDoubaoModeStore,
  type DoubaoMode,
  type DoubaoModeStore,
} from "./config.js";

// 豆包 conversation_id 通常为数字串，允许字母数字下划线连字符，拒绝 pending: 与路径字符。
export const DOUBAO_SESSION_ID = /^[A-Za-z0-9_-]{6,64}$/;
const MAX_PROGRESS_REPLY = 16_000;
const MAX_STORED_REPLY = 40_000;

export {
  createDoubaoModeStore,
  type DoubaoCliPermissionMode,
  type DoubaoMode,
  type DoubaoModeConfig,
  type DoubaoModePatch,
  type DoubaoModeStore,
} from "./config.js";
export {
  DOUBAO_CLI_INSTALL_CMD,
  DOUBAO_CLI_LOGIN_CMD,
  DOUBAO_CLI_LOGIN_PNG_CMD,
  resolveDoubaoCliCommand,
  resolveDoubaoSkillsDir,
} from "./cli-paths.js";
export {
  DOUBAO_CLI_EFFORTS,
  buildDoubaoCliPrompt,
  inspectDoubaoCliAuth,
  parseDoubaoAuthStatus,
  parseDoubaoExport,
  parseDoubaoJsonResult,
  parseDoubaoSessionList,
  parseDoubaoVersion,
  validateDoubaoCliEffort,
  type DoubaoCliAuthStatus,
  type DoubaoCliEffort,
  type DoubaoCliTurnResult,
} from "./cli-runner.js";

export interface DoubaoAdapterOptions {
  sessions: DoubaoSessionStore;
  transport: DoubaoTransport;
  now?: () => number;
  ackTimeoutMs?: number;
  modeStore?: DoubaoModeStore;
  cliRunner?: ClaudeRunner;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
  skillsDir?: string;
  cliTurnTimeoutMs?: number;
  cliReadTimeoutMs?: number;
}

function deriveTitle(content: string): string {
  const firstLine = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "豆包会话";
  return firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;
}

function normalizeError(error: unknown, fallback: string): {
  status: "rejected" | "failed" | "unknown";
  message: string;
} {
  if (error instanceof DoubaoTransportError) {
    if (error.status === "failed" && error.message.includes("请先登录豆包")) {
      return {
        status: "rejected",
        message: "尚未登录豆包；请先在「前置安装接入」（勾选 doubao-notify）或「设置 → TeamRelay」中完成豆包登录",
      };
    }
    return { status: error.status, message: error.message };
  }
  return {
    status: "unknown",
    message: error instanceof Error && error.message ? error.message : fallback,
  };
}

export function createDoubaoAdapter(options: DoubaoAdapterOptions): AgentAdapter {
  const { sessions, transport } = options;
  const now = options.now ?? Date.now;
  const ackTimeoutMs = options.ackTimeoutMs ?? 20_000;
  const modeStore = options.modeStore ?? createDoubaoModeStore(null);
  const currentMode = (): DoubaoMode => modeStore.mode();

  const inFlight = new Map<string, Promise<void>>();
  const pendingTasks = new Set<Promise<void>>();
  const disposeController = new AbortController();

  const cli = createDoubaoCliEngine({
    sessions,
    modeStore,
    runner: options.cliRunner,
    now,
    homeDir: options.homeDir,
    env: options.env,
    platform: options.platform,
    existsFile: options.existsFile,
    skillsDir: options.skillsDir,
    turnTimeoutMs: options.cliTurnTimeoutMs,
    readTimeoutMs: options.cliReadTimeoutMs,
  });

  function trackTask(task: Promise<void>): void {
    pendingTasks.add(task);
    void task.finally(() => {
      pendingTasks.delete(task);
    });
  }

  const adapter: AgentAdapter = {
    agent: "doubao",
    capabilities() {
      const isCli = currentMode() === "cli";
      return {
        listSessions: true,
        snapshot: true,
        sendMessage: true,
        runPrompt: false,
        createSession: false,
        receiveProbe: isCli,
      };
    },
    get incremental() {
      return currentMode() === "cli"
        ? (sessionId: string, baseline?: SessionCursor | null) =>
            cli.incremental(sessionId, baseline)
        : undefined;
    },
    get probeReceive() {
      return currentMode() === "cli"
        ? (
            sessionId: string,
            probeOpts?: { visibleOnly?: boolean; fresh?: boolean },
          ) => cli.probeReceive(sessionId, probeOpts)
        : undefined;
    },
    async listSessions(opts) {
      if (currentMode() === "cli") {
        return cli.listSessions(opts);
      }
      const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 1000);
      return sessions.listSessions(limit).map((item): SessionInfo => {
        const busy = inFlight.has(item.conversation_id);
        return {
          id: item.conversation_id,
          title: item.title,
          cwd: null,
          last_activity_at: item.updated_at,
          runtime: busy ? "busy" : "idle",
          held: false,
          send_allowed: !busy,
          ...(busy ? { send_reason: "上一轮豆包回复仍在生成中" } : {}),
        };
      });
    },
    async snapshot(sessionId, baseline, snapOpts): Promise<Snapshot> {
      if (currentMode() === "cli") {
        return cli.snapshot(sessionId, baseline, snapOpts);
      }
      if (typeof sessionId !== "string" || !DOUBAO_SESSION_ID.test(sessionId)) {
        throw new AdapterError("invalid_input", "豆包会话 ID 格式无效");
      }
      const session = sessions.getSession(sessionId);
      if (!session) {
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
          send_allowed: false,
          send_reason: "该会话未在本插件登记，仅支持向本插件创建的豆包会话续聊",
        };
      }
      const latest = sessions.latestTurn(sessionId);
      const busy = inFlight.has(sessionId) || latest?.status === "running";
      return {
        closed: false,
        title: session.title,
        cwd: null,
        cursor: latest
          ? {
              uuid: latest.message_id,
              timestamp: latest.updated_at,
              turn_status: latest.status,
            }
          : null,
        last_activity_at: session.updated_at,
        runtime: busy ? "busy" : "idle",
        held: false,
        runtime_error: null,
        runtime_note: "豆包状态来自本插件登记的会话与轮次记录",
        status_context: {
          runtime_source: "doubao_local_store",
          turn_status_source: "persisted_history",
          turn_status_scope: "historical",
          note: "仅追踪由本插件发起的豆包对话轮次，不包含用户在豆包网页/App 的独立操作",
        },
        send_allowed: !busy,
        ...(busy ? { send_reason: "上一轮豆包回复仍在生成中，请等待完成后再续聊" } : {}),
        check_error: null,
        finished_turn:
          latest && (latest.status === "completed" || latest.status === "failed")
            ? {
                result: latest.status,
                external_ref:
                  latest.reply_message_id ?? latest.question_id ?? latest.message_id,
              }
            : null,
        last_reply: latest?.reply ?? null,
      };
    },
    async startVisibleSession(input): Promise<StartVisibleSessionResult> {
      if (currentMode() === "cli") {
        return cli.startVisibleSession(input);
      }
      if (disposeController.signal.aborted) {
        return { status: "failed", error: "插件正在停止，未创建豆包会话" };
      }
      const content = input.content?.trim();
      if (!content) {
        throw new AdapterError("invalid_input", "豆包会话初始正文不能为空");
      }
      const resolvedTitle = input.title?.trim() || deriveTitle(content);
      const deepThink = input.deepThink === true;
      const turnMessageId = input.messageId ?? randomUUID();

      const metaBox: { value: DoubaoTurnMeta | null } = { value: null };
      let ackedConversationId: string | null = null;
      let ackedSectionId: string | null = null;
      let ackedQuestionId: string | null = null;
      let settledAck = false;
      let resolveAck!: (value: StartVisibleSessionResult) => void;
      const ackPromise = new Promise<StartVisibleSessionResult>((resolve) => {
        resolveAck = resolve;
      });
      const finishAck = (value: StartVisibleSessionResult) => {
        if (settledAck) return;
        settledAck = true;
        resolveAck(value);
      };

      const ackTimer = setTimeout(() => {
        finishAck({
          status: "unknown",
          error: "等待豆包会话确认超时，结果未知，请勿自动重发",
        });
      }, ackTimeoutMs);
      ackTimer.unref?.();

      let bgResolve!: () => void;
      const bgDone = new Promise<void>((resolve) => {
        bgResolve = resolve;
      });

      const registerOnAck = (ack: DoubaoTurnAck) => {
        if (!ack.conversation_id || !DOUBAO_SESSION_ID.test(ack.conversation_id)) return;
        if (ackedConversationId) return;
        ackedConversationId = ack.conversation_id;
        ackedSectionId = ack.section_id;
        ackedQuestionId = ack.question_id;
        const ts = now();
        sessions.upsertSession({
          conversation_id: ackedConversationId,
          title: resolvedTitle,
          last_section_id: ackedSectionId,
          now: ts,
        });
        sessions.upsertTurn({
          message_id: turnMessageId,
          conversation_id: ackedConversationId,
          question_id: ackedQuestionId,
          section_id: ackedSectionId,
          deep_think: deepThink,
          status: "running",
          now: ts,
        });
        inFlight.set(ackedConversationId, bgDone);
        clearTimeout(ackTimer);
        finishAck({
          status: "started",
          session_id: ackedConversationId,
          external_ref: ackedQuestionId ?? ackedConversationId,
          title: resolvedTitle,
        });
      };

      const work = (async () => {
        try {
          const response = await transport.chat({
            prompt: content,
            model_item_key: "0",
            thinking: deepThink,
            tools: [],
            signal: disposeController.signal,
            onAck: registerOnAck,
            onMeta: (meta) => {
              metaBox.value = meta;
            },
          });
          if (disposeController.signal.aborted) {
            clearTimeout(ackTimer);
            finishAck({ status: "unknown", error: "插件正在停止，豆包新建会话结果未知" });
            return;
          }
          const latestMeta = metaBox.value;
          const convId =
            ackedConversationId ??
            latestMeta?.conversation_id ??
            response.external_ref ??
            null;
          const ts = now();
          if (convId && DOUBAO_SESSION_ID.test(convId)) {
            if (!ackedConversationId) {
              ackedConversationId = convId;
              sessions.upsertSession({
                conversation_id: convId,
                title: resolvedTitle,
                last_section_id: latestMeta?.section_id ?? null,
                last_message_index: latestMeta?.message_index ?? null,
                now: ts,
              });
            } else {
              sessions.updateSessionAnchor({
                conversation_id: convId,
                last_section_id: latestMeta?.section_id ?? ackedSectionId,
                last_message_index: latestMeta?.message_index ?? null,
                now: ts,
              });
            }
            sessions.upsertTurn({
              message_id: turnMessageId,
              conversation_id: convId,
              question_id: latestMeta?.question_id ?? ackedQuestionId,
              reply_message_id: latestMeta?.reply_message_id ?? null,
              section_id: latestMeta?.section_id ?? ackedSectionId,
              deep_think: deepThink,
              status: "completed",
              reply: response.output ? response.output.slice(0, MAX_STORED_REPLY) : null,
              error: null,
              now: ts,
            });
            clearTimeout(ackTimer);
            finishAck({
              status: "started",
              session_id: convId,
              external_ref: latestMeta?.question_id ?? ackedQuestionId ?? convId,
              title: resolvedTitle,
            });
          } else {
            clearTimeout(ackTimer);
            finishAck({
              status: "unknown",
              error: "豆包未返回有效会话 ID，请先核对豆包对话列表，不要盲目重发",
            });
          }
        } catch (error) {
          clearTimeout(ackTimer);
          const norm = normalizeError(error, "豆包新建会话结果未知，请勿自动重发");
          if (ackedConversationId && !disposeController.signal.aborted) {
            const latestMeta = metaBox.value;
            try {
              sessions.finishTurn({
                message_id: turnMessageId,
                status: norm.status === "unknown" ? "unknown" : "failed",
                reply: null,
                error: norm.message,
                question_id: latestMeta?.question_id ?? ackedQuestionId,
                reply_message_id: latestMeta?.reply_message_id ?? null,
                section_id: latestMeta?.section_id ?? ackedSectionId,
                now: now(),
              });
            } catch { /* 停止阶段数据库可能已关闭，重启对账会收敛残留 running。 */ }
          }
          if (norm.status === "rejected") {
            finishAck({ status: "rejected", reason: norm.message });
          } else if (norm.status === "failed") {
            finishAck({ status: "failed", error: norm.message });
          } else {
            finishAck({ status: "unknown", error: norm.message });
          }
        } finally {
          if (ackedConversationId && inFlight.get(ackedConversationId) === bgDone) {
            inFlight.delete(ackedConversationId);
          }
          bgResolve();
        }
      })();
      trackTask(work);
      return await ackPromise;
    },
    async sendMessage(sessionId, text, opts): Promise<SendResult> {
      if (currentMode() === "cli") {
        return cli.sendMessage(sessionId, text, opts);
      }
      if (disposeController.signal.aborted) {
        return { status: "failed", error: "插件正在停止，未发送消息" };
      }
      if (typeof sessionId !== "string" || !DOUBAO_SESSION_ID.test(sessionId)) {
        return { status: "rejected", reason: "豆包会话 ID 格式无效" };
      }
      const session = sessions.getSession(sessionId);
      if (!session) {
        return {
          status: "rejected",
          reason: "仅支持向本插件创建的豆包会话续聊；请先通过 start.mjs 创建豆包会话",
        };
      }
      if (inFlight.has(sessionId)) {
        return {
          status: "rejected",
          reason: "该豆包会话上一轮仍在生成中，请先用 --progress 等待完成后再继续发送",
        };
      }
      const deepThink = opts?.deepThink === true;
      const turnMessageId = opts?.messageId ?? randomUUID();

      let bgResolve!: () => void;
      const bgDone = new Promise<void>((resolve) => {
        bgResolve = resolve;
      });
      // 先占位，防止同一毫秒并发进入发送导致同会话锚点冲突。
      inFlight.set(sessionId, bgDone);

      const metaBox: { value: DoubaoTurnMeta | null } = { value: null };
      let acked = false;
      let ackedQuestionId: string | null = null;
      let ackedSectionId: string | null = session.last_section_id;
      let settledAck = false;
      let resolveAck!: (value: SendResult) => void;
      const ackPromise = new Promise<SendResult>((resolve) => {
        resolveAck = resolve;
      });
      const finishAck = (value: SendResult) => {
        if (settledAck) return;
        settledAck = true;
        resolveAck(value);
      };

      const ackTimer = setTimeout(() => {
        finishAck({
          status: "unknown",
          error: "等待豆包会话确认超时，结果未知，请勿自动重发",
        });
      }, ackTimeoutMs);
      ackTimer.unref?.();

      const registerOnAck = (ack: DoubaoTurnAck) => {
        if (acked) return;
        acked = true;
        ackedQuestionId = ack.question_id;
        ackedSectionId = ack.section_id ?? ackedSectionId;
        const ts = now();
        sessions.updateSessionAnchor({
          conversation_id: sessionId,
          last_section_id: ackedSectionId,
          now: ts,
        });
        sessions.upsertTurn({
          message_id: turnMessageId,
          conversation_id: sessionId,
          question_id: ackedQuestionId,
          section_id: ackedSectionId,
          deep_think: deepThink,
          status: "running",
          now: ts,
        });
        clearTimeout(ackTimer);
        finishAck({
          status: "sent",
          external_ref: ackedQuestionId ?? sessionId,
        });
      };

      const work = (async () => {
        try {
          const response = await transport.chat({
            prompt: text,
            model_item_key: "0",
            thinking: deepThink,
            tools: [],
            conversation_id: sessionId,
            last_section_id: session.last_section_id,
            last_message_index: session.last_message_index,
            signal: disposeController.signal,
            onAck: registerOnAck,
            onMeta: (meta) => {
              metaBox.value = meta;
            },
          });
          if (disposeController.signal.aborted) {
            clearTimeout(ackTimer);
            finishAck({ status: "unknown", error: "插件正在停止，豆包发送结果未知" });
            return;
          }
          const latestMeta = metaBox.value;
          const ts = now();
          sessions.updateSessionAnchor({
            conversation_id: sessionId,
            last_section_id: latestMeta?.section_id ?? ackedSectionId,
            last_message_index: latestMeta?.message_index ?? null,
            now: ts,
          });
          sessions.upsertTurn({
            message_id: turnMessageId,
            conversation_id: sessionId,
            question_id: latestMeta?.question_id ?? ackedQuestionId,
            reply_message_id: latestMeta?.reply_message_id ?? null,
            section_id: latestMeta?.section_id ?? ackedSectionId,
            deep_think: deepThink,
            status: "completed",
            reply: response.output ? response.output.slice(0, MAX_STORED_REPLY) : null,
            error: null,
            now: ts,
          });
          clearTimeout(ackTimer);
          finishAck({
            status: "sent",
            external_ref: latestMeta?.question_id ?? ackedQuestionId ?? sessionId,
          });
        } catch (error) {
          clearTimeout(ackTimer);
          const norm = normalizeError(error, "豆包发送结果未知，请勿自动重发");
          if (acked && !disposeController.signal.aborted) {
            const latestMeta = metaBox.value;
            try {
              sessions.finishTurn({
                message_id: turnMessageId,
                status: norm.status === "unknown" ? "unknown" : "failed",
                reply: null,
                error: norm.message,
                question_id: latestMeta?.question_id ?? ackedQuestionId,
                reply_message_id: latestMeta?.reply_message_id ?? null,
                section_id: latestMeta?.section_id ?? ackedSectionId,
                now: now(),
              });
            } catch { /* 停止阶段数据库可能已关闭，重启对账会收敛残留 running。 */ }
          }
          if (norm.status === "rejected") {
            finishAck({ status: "rejected", reason: norm.message });
          } else if (norm.status === "failed") {
            finishAck({ status: "failed", error: norm.message });
          } else {
            finishAck({ status: "unknown", error: norm.message });
          }
        } finally {
          if (inFlight.get(sessionId) === bgDone) {
            inFlight.delete(sessionId);
          }
          bgResolve();
        }
      })();
      trackTask(work);
      return await ackPromise;
    },
    async messageProgress(sessionId, message): Promise<MessageProgress> {
      if (currentMode() === "cli") {
        return cli.messageProgress(sessionId, message);
      }
      const turn = sessions.getTurn(message.message_id);
      if (!turn || turn.conversation_id !== sessionId) {
        return {
          status: "not_observed",
          turn_id: null,
          reply: null,
          truncated: false,
          note: "未找到该请求的豆包轮次记录（可能已过保留期或尚未受理）",
        };
      }
      if (turn.status === "running") {
        return {
          status: "observed",
          turn_id: turn.question_id,
          reply: null,
          truncated: false,
          note: turn.deep_think
            ? "豆包正在深度思考并生成回复，请稍后再查询"
            : "豆包正在生成回复，请稍后再查询",
        };
      }
      if (turn.status === "completed") {
        const raw = turn.reply ?? "";
        const truncated = raw.length > MAX_PROGRESS_REPLY;
        return {
          status: "completed",
          turn_id: turn.reply_message_id ?? turn.question_id,
          reply: truncated ? raw.slice(0, MAX_PROGRESS_REPLY) : raw,
          truncated,
          note: turn.deep_think ? "豆包深度思考已完成" : "豆包已完成本轮回复",
        };
      }
      if (turn.status === "failed") {
        return {
          status: "failed",
          turn_id: turn.question_id,
          reply: null,
          truncated: false,
          note: turn.error ?? "豆包本轮执行失败",
        };
      }
      return {
        status: "unknown",
        turn_id: turn.question_id,
        reply: null,
        truncated: false,
        note: turn.error ?? "豆包本轮结果未知，请前往豆包对话页核对",
      };
    },
    async runPrompt() {
      return { status: "rejected", reason: "豆包不支持 runPrompt 一次性命令行任务" };
    },
    async dispose() {
      disposeController.abort();
      await cli.dispose();
      if (pendingTasks.size) {
        await Promise.allSettled([...pendingTasks]);
      }
    },
  };

  return adapter;
}
