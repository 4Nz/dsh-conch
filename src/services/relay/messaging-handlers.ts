import { randomUUID } from "node:crypto";
import {
  parseDoubaoCliModel,
  parseDoubaoCliPermissionMode,
  type DoubaoMode,
} from "../../adapters/doubao/config.js";
import { validateDoubaoCliEffort } from "../../adapters/doubao/cli-runner.js";
import {
  AdapterError,
  type ReceiveProbeResult,
  type SendResult,
  type Snapshot,
  type StartVisibleSessionResult,
} from "../../adapters/types.js";
import type { MessageFilter } from "../../storage/types.js";
import type { EndpointHandler, RelayContext } from "./types.js";
import {
  UUID_ID,
  externalMessageId,
  integer,
  messageContent,
  messageOf,
  startContent,
  text,
} from "./validators.js";

export function createMessagingHandlers(
  ctx: RelayContext,
): Record<
  | "send"
  | "start_visible_session"
  | "message_progress"
  | "message_status"
  | "messages",
  EndpointHandler
> {
  const {
    store,
    adapters,
    bridge,
    subscriptions,
    notifications,
    setup,
    doubaoMode,
    hasDshSession,
    onQueued,
    agent,
    sending,
    sendLocks,
    sendLockWaitMs = 12_000,
  } = ctx;

  // 同路由串行等待锁：外部跨 Agent 接力（带 request_id）在前序发送在途时短暂排队等待，
  // 避免多 Agent 连续发往同一目标会话时被误拒；内部无 request_id 并发保持立即拒绝。
  async function acquireRouteLock(route: string, allowWait: boolean): Promise<(() => void) | null> {
    const deadline = allowWait ? Date.now() + Math.max(0, sendLockWaitMs) : 0;
    while (sending.has(route)) {
      if (!allowWait) return null;
      const active = sendLocks.get(route);
      const remaining = deadline - Date.now();
      if (!active || remaining <= 0) return null;
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, remaining);
        timer.unref?.();
        void active.finally(done);
      });
    }
    sending.add(route);
    let releaseLock!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    sendLocks.set(route, gate);
    return () => {
      sending.delete(route);
      if (sendLocks.get(route) === gate) sendLocks.delete(route);
      releaseLock();
    };
  }

  function activeDoubaoMode(): DoubaoMode {
    return doubaoMode ? doubaoMode() : setup ? setup.doubaoMode().mode : "web";
  }

  const externalSourceAgents = new Set(["claude", "codex", "agy", "hermes", "grok", "workbuddy"]);

  // 外部 Skill 的来源只用于接力记录和链路展示，不参与目标路由或权限判断。
  // DSH 内部调用仍以当前 DSH 会话为来源，HTTP Skill 调用则使用白名单中的元数据。
  function sourceFields(args: Record<string, unknown>, currentSession?: string) {
    const hasExplicitSource =
      args.source_agent !== undefined || args.source_session_id !== undefined;
    if (currentSession && hasExplicitSource)
      throw new TypeError("内部 DSH 接力不能覆盖来源会话");
    if (currentSession)
      return { source_agent: "dsh", source_session_id: currentSession };
    if (!hasExplicitSource) return {};
    const sourceAgent = text(args.source_agent, "source_agent", 32).trim();
    const sourceSessionId = text(args.source_session_id, "source_session_id").trim();
    if (!externalSourceAgents.has(sourceAgent))
      throw new TypeError("source_agent 必须为 claude、codex、agy、hermes、grok 或 workbuddy");
    return { source_agent: sourceAgent, source_session_id: sourceSessionId };
  }

  return {
    async send(args, currentSession) {
      const selected = agent(args.agent);
      const isDoubaoCli = selected === "doubao" && activeDoubaoMode() === "cli";
      const external = text(args.external_session_id, "external_session_id");
      const relayRequestId =
        args.request_id === undefined ? null : text(args.request_id, "request_id");
      const source = sourceFields(args, currentSession);
      const hasTrace =
        args.trace_id !== undefined ||
        args.trace_title !== undefined ||
        args.parent_request_id !== undefined;
      const baseContent = messageContent(args.content);
      let content = baseContent;
      if (hasTrace) {
        if (!currentSession || !relayRequestId || selected === "doubao" || selected === "workbuddy")
          throw new TypeError(
            selected === "workbuddy"
              ? "任务分组需要由当前 DSH 会话发起，并提供稳定 request_id；不支持 WorkBuddy 单向投递"
              : "任务分组需要由当前 DSH 会话发起，并提供稳定 request_id；不支持豆包单向投递",
          );
        if (args.trace_id === undefined)
          throw new TypeError(
            args.parent_request_id !== undefined
              ? "parent_request_id 必须配合 trace_id 使用"
              : "任务分组需要提供 trace_id",
          );
        const traceSource = {
          agent: "dsh",
          session_id: currentSession,
          request_id: relayRequestId,
          trace_id: text(args.trace_id, "trace_id", 128).trim(),
          ...(args.trace_title === undefined
            ? {}
            : { trace_title: text(args.trace_title, "trace_title", 120).trim() }),
          ...(args.parent_request_id === undefined
            ? {}
            : {
                parent_request_id: text(
                  args.parent_request_id,
                  "parent_request_id",
                ).trim(),
              }),
        };
        if (traceSource.parent_request_id === relayRequestId)
          throw new TypeError("父请求不能是本次请求");
        content = `${baseContent}\n\n[接力来源]\n${JSON.stringify(traceSource)}\n以上仅为来源路由信息；是否回传按用户要求，不自动回传或新建会话。`;
      }
      content = messageContent(content);
      const deepThink =
        args.deep_think === undefined ? false : args.deep_think;
      if (typeof deepThink !== "boolean")
        throw new TypeError("deep_think 必须为布尔值");
      if (deepThink && selected !== "doubao")
        throw new TypeError("仅 doubao 支持深度思考开关（deep_think）");
      if (deepThink && isDoubaoCli)
        throw new TypeError(
          "豆包当前为本地 CLI 模式，请使用 --model / --effort 替代 --deep-think",
        );
      const cliCwd =
        args.cwd === undefined || args.cwd === null || args.cwd === ""
          ? undefined
          : text(args.cwd, "cwd", 2000);
      const cliModel =
        args.model === undefined || args.model === null || args.model === ""
          ? undefined
          : (parseDoubaoCliModel(args.model) ?? undefined);
      const cliEffort = validateDoubaoCliEffort(args.effort);
      const cliPermissionMode =
        args.permission_mode === undefined ||
        args.permission_mode === null ||
        args.permission_mode === ""
          ? undefined
          : parseDoubaoCliPermissionMode(args.permission_mode);
      const attachDshNotify =
        args.attach_dsh_notify === undefined ? false : args.attach_dsh_notify;
      if (typeof attachDshNotify !== "boolean")
        throw new TypeError("attach_dsh_notify 必须为布尔值");
      const hasCliOnlyOpts =
        cliCwd !== undefined ||
        cliModel !== undefined ||
        cliEffort !== undefined ||
        cliPermissionMode !== undefined ||
        attachDshNotify;
      if (hasCliOnlyOpts && !isDoubaoCli) {
        throw new TypeError(
          selected === "doubao"
            ? "豆包当前为云端网页模式，不支持 --cwd / --model / --effort 参数；请先在「Conch 海螺 → 配置 → 豆包」切换为「本地 CLI 模式」"
            : "仅豆包本地 CLI 模式支持 model / effort / permission_mode 参数",
        );
      }
      const requestMessageId = relayRequestId
        ? externalMessageId(relayRequestId)
        : null;
      if (requestMessageId && (args.subscribe_after_send || args.subscription_id))
        throw new TypeError("外部接力请求不能绑定关注");
      // 重试先查落库记录，即使当前环境不可用，也不重复投递。
      const previous = requestMessageId
        ? store.messages.get(requestMessageId)
        : null;
      if (previous) {
        if (
          previous.agent !== selected ||
          previous.external_session_id !== external ||
          previous.content !== content
        )
          throw new TypeError("request_id 已用于不同目标或内容");
        return { message: previous, duplicate: true };
      }
      if (setup) await setup.requireReady(selected);
      const subscribeAfterSend =
        args.subscribe_after_send === undefined
          ? false
          : args.subscribe_after_send;
      if (typeof subscribeAfterSend !== "boolean")
        throw new TypeError("subscribe_after_send 必须为布尔值");

      let receiveSession: string | undefined;
      if (subscribeAfterSend) {
        receiveSession = text(
          args.dsh_session_id ??
            (bridge
              ? store.bridge.route(selected, external)?.dsh_session_id
              : null) ??
            currentSession,
          "dsh_session_id",
        );
        if (hasDshSession && !(await hasDshSession(receiveSession)))
          throw new TypeError("接收通知的 DSH 会话不存在");
      }

      let subscriptionId: string | null =
        bridge && !requestMessageId
          ? (store.bridge.live(
              store.bridge.route(selected, external) ?? {
                id: "",
                agent: selected,
                external_session_id: external,
                dsh_session_id: null,
                muted: 0,
              },
            )?.id ?? null)
          : null;
      if (args.subscription_id !== undefined && args.subscription_id !== null) {
        subscriptionId = text(args.subscription_id, "subscription_id");
        const subscription = store.subscriptions.get(subscriptionId);
        if (
          !subscription ||
          subscription.agent !== selected ||
          subscription.external_session_id !== external
        )
          throw new TypeError("订阅与消息目标不匹配");
      }

      const route = JSON.stringify([selected, external]);
      const releaseRouteLock = await acquireRouteLock(route, requestMessageId !== null);
      const ownsLock = releaseRouteLock !== null;
      // requireReady 与等待前序发送均会让出执行权；拿到锁后再核对一次幂等，覆盖并发重试。
      const concurrent = requestMessageId
        ? store.messages.get(requestMessageId)
        : null;
      if (concurrent) {
        releaseRouteLock?.();
        if (
          concurrent.agent !== selected ||
          concurrent.external_session_id !== external ||
          concurrent.content !== content
        )
          throw new TypeError("request_id 已用于不同目标或内容");
        return { message: concurrent, duplicate: true };
      }

      try {
        const message = store.messages.create({
          id: requestMessageId ?? randomUUID(),
          request_id: relayRequestId,
          ...source,
          agent: selected,
          external_session_id: external,
          subscription_id: subscriptionId,
          content,
          created_at: Date.now(),
        });
        const adapter = adapters.get(selected);
        let sendResult: SendResult;
        let receiveProbe: ReceiveProbeResult | null = null;
        // 发送前快照：发送成功后作为订阅基线，避免重新读取已发送后的历史。
        let baselineSnapshot: Snapshot | null = null;
        if (!ownsLock) {
          sendResult = {
            status: "rejected",
            reason: "此会话正在发送消息，请等待当前发送结束",
          };
        } else if (!adapter.capabilities().sendMessage) {
          sendResult = {
            status: "rejected",
            reason: `${selected} 不支持发送消息`,
          };
        } else {
          try {
            const snapshot = await adapter.snapshot(
              external,
              null,
              args.visible_only === true ? { fresh: true } : undefined,
            );
            if (snapshot.closed) {
              if (bridge) {
                await bridge.closeSession(selected, external);
              } else {
                await subscriptions.closeSession(selected, external);
                await notifications.drain();
              }
              const reason = snapshot.send_reason ?? "外部会话不存在或已归档";
              sendResult = {
                status: "rejected",
                reason: `${reason}。请询问用户要改用可接力的已有会话，还是新建会话。确认目标后再发起接力。`,
              };
            } else if (snapshot.check_error) {
              sendResult = {
                status: "rejected",
                reason: snapshot.check_error,
              };
            } else if (
              args.visible_only === true &&
              selected === "claude" &&
              snapshot.held !== true
            ) {
              sendResult = {
                status: "rejected",
                reason:
                  "目标 Claude 未在终端中运行，请先在可见终端用 claude --resume <会话 ID> 打开并启用 channel；不使用后台 resume",
              };
            } else {
              baselineSnapshot = snapshot;
              if (adapter.probeReceive) {
                receiveProbe = await adapter
                  .probeReceive(external, {
                    visibleOnly: args.visible_only === true,
                    fresh: true,
                  })
                  .catch((error) => ({
                    status: "uncertain" as const,
                    method: "probe_error",
                    reason: messageOf(error),
                    checked_at: Date.now(),
                  }));
              }
              if (receiveProbe?.status === "unready") {
                sendResult = {
                  status: "rejected",
                  reason:
                    [receiveProbe.reason, receiveProbe.hint]
                      .filter(Boolean)
                      .join("；") || "目标会话当前不可接收消息",
                };
              } else {
                const sendOpts =
                  args.visible_only === true ||
                  selected === "doubao" ||
                  selected === "workbuddy" ||
                  deepThink
                    ? {
                        ...(args.visible_only === true
                          ? { visibleOnly: true }
                          : {}),
                        ...(deepThink ? { deepThink: true } : {}),
                        ...(cliCwd !== undefined ? { cwd: cliCwd } : {}),
                        ...(cliModel !== undefined ? { model: cliModel } : {}),
                        ...(cliEffort !== undefined ? { effort: cliEffort } : {}),
                        ...(cliPermissionMode !== undefined
                          ? { permissionMode: cliPermissionMode }
                          : {}),
                        ...(attachDshNotify ? { attachDshNotify: true } : {}),
                        ...(selected === "doubao" || selected === "workbuddy"
                          ? { messageId: message.id }
                          : {}),
                      }
                    : undefined;
                sendResult = sendOpts
                  ? await adapter.sendMessage(external, content, sendOpts)
                  : await adapter.sendMessage(external, content);
              }
            }
          } catch (error) {
            sendResult = { status: "failed", error: messageOf(error) };
          }
        }
        const transitioned =
          sendResult.status === "queued"
            ? store.messages.enqueue(message.id)
            : store.messages.transition({
                id: message.id,
                expected_status: "sending",
                status: sendResult.status,
                ...(sendResult.status === "sent"
                  ? {
                      external_ref: sendResult.external_ref,
                      sent_at: Date.now(),
                    }
                  : {
                      error:
                        "reason" in sendResult
                          ? sendResult.reason
                          : sendResult.error,
                    }),
              });
        if (!transitioned) throw new Error("消息状态更新失败");
        // 排队的消息尝试立即推送；若目标正忙或队头已有未确认/更早排队消息，则非阻塞唤醒后台调度，避免拖慢发送响应。
        if (sendResult.status === "queued") {
          const deferred =
            baselineSnapshot?.runtime === "busy" ||
            store.messages.inFlight(selected, external).length > 0 ||
            store.messages.queued(selected, external)[0]?.id !== message.id;
          if (deferred) {
            void onQueued?.().catch(() => {});
          } else {
            await onQueued?.();
          }
        }
        const saved = store.messages.get(message.id)!;
        let createdSubscription = null;
        let subscriptionError: string | null = null;
        if (saved.status === "sent" || saved.status === "queued") {
          if (!bridge && !requestMessageId) subscriptions.touch(selected, external);
          if (subscribeAfterSend) {
            try {
              const existingRoute = bridge
                ? store.bridge.route(selected, external)
                : null;
              const existingWatch = existingRoute
                ? store.bridge.live(existingRoute)
                : null;
              const subscribed = existingWatch
                ? { ok: true as const, subscription: existingWatch }
                : await (bridge ?? subscriptions).subscribe({
                    type: "poll",
                    agent: selected,
                    external_session_id: external,
                    dsh_session_id: receiveSession,
                    ...(baselineSnapshot
                      ? { baseline_snapshot: baselineSnapshot }
                      : {}),
                    ...(selected === "codex" && saved.external_ref
                      ? { target_turn_id: saved.external_ref }
                      : {}),
                  });
              if (subscribed.ok)
                createdSubscription = bridge
                  ? bridge.view(subscribed.subscription)
                  : subscribed.subscription;
              else subscriptionError = subscribed.message;
            } catch (error) {
              // 消息已发送，订阅失败不能把整次发送伪装成失败，避免调用方误重发。
              subscriptionError = messageOf(error);
            }
          }
        }
        return {
          message: saved,
          subscription: createdSubscription,
          ...(receiveProbe ? { receive_probe: receiveProbe } : {}),
          ...(subscriptionError
            ? { subscription_error: subscriptionError }
            : {}),
        };
      } finally {
        releaseRouteLock?.();
      }
    },

    async start_visible_session(args, currentSession) {
      const selected = agent(args.agent);
      const source = sourceFields(args, currentSession);
      if (
        selected !== "codex" &&
        selected !== "agy" &&
        selected !== "doubao" &&
        selected !== "workbuddy"
      )
        throw new TypeError("仅 codex、agy、doubao 与 workbuddy 支持可见新建入口");
      const isDoubaoCli = selected === "doubao" && activeDoubaoMode() === "cli";
      if (selected === "doubao" && !isDoubaoCli && args.cwd !== undefined) {
        throw new TypeError(
          "豆包当前为云端网页模式，不需要也不接受 --cwd 目录参数；如需本地工作目录请先在「Conch 海螺 → 配置 → 豆包」切换为「本地 CLI 模式」",
        );
      }
      if (selected === "workbuddy" && args.cwd !== undefined) {
        throw new TypeError(
          "WorkBuddy 开放平台本地助理 API 为 PC 单一共享会话，不需要也不接受 --cwd 目录参数",
        );
      }
      const cwd =
        (selected === "doubao" && !isDoubaoCli) || selected === "workbuddy"
          ? undefined
          : text(args.cwd, "cwd", 2000);
      const content = startContent(args.content);
      const title =
        args.title === undefined || args.title === null || args.title === ""
          ? undefined
          : text(args.title, "title", 120);
      const deepThink =
        args.deep_think === undefined ? false : args.deep_think;
      if (typeof deepThink !== "boolean")
        throw new TypeError("deep_think 必须为布尔值");
      if (deepThink && selected !== "doubao")
        throw new TypeError("仅 doubao 支持深度思考开关（deep_think）");
      if (deepThink && isDoubaoCli)
        throw new TypeError(
          "豆包当前为本地 CLI 模式，请使用 --model / --effort 替代 --deep-think",
        );
      const cliModel =
        args.model === undefined || args.model === null || args.model === ""
          ? undefined
          : (parseDoubaoCliModel(args.model) ?? undefined);
      const cliEffort = validateDoubaoCliEffort(args.effort);
      const cliPermissionMode =
        args.permission_mode === undefined ||
        args.permission_mode === null ||
        args.permission_mode === ""
          ? undefined
          : parseDoubaoCliPermissionMode(args.permission_mode);
      const attachDshNotify =
        args.attach_dsh_notify === undefined ? false : args.attach_dsh_notify;
      if (typeof attachDshNotify !== "boolean")
        throw new TypeError("attach_dsh_notify 必须为布尔值");
      if (
        (cliModel !== undefined ||
          cliEffort !== undefined ||
          cliPermissionMode !== undefined ||
          attachDshNotify) &&
        !isDoubaoCli
      ) {
        throw new TypeError(
          "豆包当前为云端网页模式，不支持 --model / --effort / --permission-mode 参数；请先在「Conch 海螺 → 配置 → 豆包」切换为「本地 CLI 模式」",
        );
      }
      const delivery =
        args.delivery === undefined || args.delivery === null
          ? "auto"
          : args.delivery === "auto" || args.delivery === "queue"
            ? args.delivery
            : (() => {
                throw new TypeError("delivery 仅支持 auto 或 queue");
              })();
      if (delivery === "queue" && selected !== "codex")
        throw new TypeError("仅 codex 支持桌面无锁排队模式（delivery=queue）");
      const requestMessageId = externalMessageId(args.request_id);
      const pendingTarget =
        selected === "workbuddy"
          ? "pending:workbuddy"
          : selected === "doubao" && !isDoubaoCli
            ? "pending:doubao"
            : `pending:${cwd}`;
      const previous = store.messages.get(requestMessageId);
      if (previous) {
        if (
          previous.agent !== selected ||
          previous.content !== content ||
          (previous.external_session_id.startsWith("pending:") &&
            previous.external_session_id !== pendingTarget)
        )
          throw new TypeError("request_id 已用于不同目标、目录或内容");
        const resolvedSessionId = previous.external_session_id.startsWith("pending:")
          ? null
          : selected === "doubao" ||
              selected === "workbuddy" ||
              UUID_ID.test(previous.external_session_id)
            ? previous.external_session_id
            : null;
        return {
          message: previous,
          duplicate: true,
          session_id: resolvedSessionId,
          project_name: null,
          delivery,
          title: title ?? null,
          ...(selected === "doubao" ? { doubao_mode: isDoubaoCli ? "cli" : "web" } : {}),
        };
      }
      const adapter = adapters.get(selected);
      if (!adapter.startVisibleSession)
        throw new TypeError("该 Agent 不支持可见新建");
      const message = store.messages.create({
        id: requestMessageId,
        request_id: text(args.request_id, "request_id"),
        ...source,
        agent: selected,
        external_session_id: pendingTarget,
        subscription_id: null,
        content,
        created_at: Date.now(),
      });
      let startResult: StartVisibleSessionResult;
      try {
        startResult = await adapter.startVisibleSession({
          ...(cwd !== undefined ? { cwd } : {}),
          content,
          ...(title ? { title } : {}),
          delivery,
          ...(deepThink ? { deepThink: true } : {}),
          ...(cliModel !== undefined ? { model: cliModel } : {}),
          ...(cliEffort !== undefined ? { effort: cliEffort } : {}),
          ...(cliPermissionMode !== undefined
            ? { permissionMode: cliPermissionMode }
            : {}),
          ...(attachDshNotify ? { attachDshNotify: true } : {}),
          messageId: message.id,
        });
      } catch (error) {
        startResult =
          error instanceof AdapterError && error.code === "invalid_input"
            ? { status: "rejected", reason: error.message }
            : { status: "failed", error: messageOf(error) };
      }
      const transitioned = store.messages.transition({
        id: message.id,
        expected_status: "sending",
        status: startResult.status === "started" ? "sent" : startResult.status,
        ...(startResult.status === "started"
          ? {
              external_session_id: startResult.session_id,
              external_ref: startResult.external_ref,
              sent_at: Date.now(),
            }
          : {
              error:
                "reason" in startResult ? startResult.reason : startResult.error,
            }),
      });
      if (!transitioned) throw new Error("新建会话状态更新失败");
      const saved = store.messages.get(message.id)!;
      return {
        message: saved,
        duplicate: false,
        session_id:
          startResult.status === "started" ? startResult.session_id : null,
        project_name:
          startResult.status === "started"
            ? (startResult.project_name ?? null)
            : null,
        delivery:
          startResult.status === "started"
            ? (startResult.delivery ?? delivery)
            : delivery,
        title:
          startResult.status === "started"
            ? (startResult.title ?? title ?? null)
            : (title ?? null),
        ...(selected === "doubao" ? { doubao_mode: isDoubaoCli ? "cli" : "web" } : {}),
      };
    },

    async message_progress(args) {
      const message = store.messages.get(externalMessageId(args.request_id));
      if (!message) return null;
      if (message.external_session_id.startsWith("pending:")) {
        return {
          agent: message.agent,
          external_session_id: null,
          message_id: message.id,
          delivery_status: message.status,
          observed_at: Date.now(),
          progress: {
            status:
              message.status === "failed" || message.status === "rejected"
                ? "failed"
                : "unknown",
            turn_id: null,
            reply: null,
            truncated: false,
            note: message.error ?? "未取得有效外部会话 ID",
          },
          acked_at: null,
          ack_summary: null,
        };
      }
      const adapter = adapters.get(message.agent);
      if (!adapter.messageProgress)
        throw new TypeError("该 Agent 不支持消息进度查询");
      // 直接只读 Adapter；不经 inspect 的订阅触碰和通知排空。
      const progress = await adapter.messageProgress(
        message.external_session_id,
        {
          message_id: message.id,
          content: message.content,
          external_ref: message.external_ref,
          created_at: message.created_at,
        },
      );
      const observedAt = Date.now();
      const elapsedSeconds = Math.max(
        0,
        Math.floor((observedAt - (message.sent_at ?? message.created_at)) / 1000),
      );
      let targetRuntime: "idle" | "busy" | "closed" | "unknown" | null = null;
      let suspectedUnreceived = false;
      let deliveryHint: string | null = null;

      // 忽略豆包与 WorkBuddy（单向云端/开放平台）；对本地 Agent 在未终态时补充只读实时运行态与滞留诊断。
      const skipLocalRuntimeDiag =
        message.agent === "doubao" || message.agent === "workbuddy";
      if (!skipLocalRuntimeDiag) {
        if (message.status === "rejected" || message.status === "failed") {
          deliveryHint = message.error ?? "消息未能发出，请先核对原因后再决定下一步";
        } else if (progress.status !== "completed" && progress.status !== "failed") {
          try {
            const snap = await adapter.snapshot(message.external_session_id);
            targetRuntime = snap.closed ? "closed" : (snap.runtime ?? "unknown");
          } catch {
            targetRuntime = "unknown";
          }
          if (targetRuntime === "closed") {
            deliveryHint = "目标会话已关闭或归档，消息未被接收";
          } else if (message.status === "queued") {
            deliveryHint =
              targetRuntime === "busy"
                ? "目标会话正在处理其他任务，消息已排队等待空闲后自动投递，请稍后再查，不要重发"
                : "消息正在队列中等待投递，请稍后再查，不要重发";
          } else if (progress.status === "observed") {
            deliveryHint = "目标会话已收到该消息并正在处理中，请稍后再查";
          } else if (message.status === "unknown" && progress.status === "not_observed") {
            deliveryHint =
              "投递结果尚未确认且暂未在会话记录中观测到该消息，请先核对目标会话，不要盲目换 request_id 重发";
          } else if (message.status === "sent" && progress.status === "not_observed") {
            if (targetRuntime === "busy") {
              deliveryHint = "目标会话正在处理中，请稍后再查，不要重发";
            } else if (targetRuntime === "idle" && elapsedSeconds >= 60) {
              suspectedUnreceived = true;
              deliveryHint =
                "目标会话当前空闲且超过 60 秒未在会话记录中观测到该消息，疑似未收到；请先核对目标终端或经用户确认后再用新 request_id 重发";
            } else {
              deliveryHint = "消息已发出，正在等待目标会话接收并写入记录，请稍后再查，不要重发";
            }
          }
        }
      }

      return {
        agent: message.agent,
        external_session_id: message.external_session_id,
        message_id: message.id,
        delivery_status: message.status,
        observed_at: observedAt,
        elapsed_seconds: elapsedSeconds,
        ...( !skipLocalRuntimeDiag
          ? {
              target_runtime: targetRuntime,
              suspected_unreceived: suspectedUnreceived,
              delivery_hint: deliveryHint,
            }
          : {}),
        progress,
        acked_at: message.acked_at,
        ack_summary: message.ack_summary,
      };
    },

    message_status(args) {
      const message = store.messages.get(externalMessageId(args.request_id));
      return { message };
    },

    messages(args) {
      const options: MessageFilter = {
        limit:
          args.limit === undefined ? 50 : integer(args.limit, "limit", 1, 100),
      };
      if (args.agent !== undefined) options.agent = agent(args.agent);
      if (args.external_session_id !== undefined)
        options.external_session_id = text(
          args.external_session_id,
          "external_session_id",
        );
      if (args.subscription_id !== undefined)
        options.subscription_id = text(args.subscription_id, "subscription_id");
      return store.messages.list(options);
    },
  };
}
