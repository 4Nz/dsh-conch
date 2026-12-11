import { randomUUID } from "node:crypto";
import {
  AdapterError,
  type SendResult,
  type Snapshot,
  type StartVisibleSessionResult,
} from "../../adapters/types.js";
import { LOCAL_DEVICE_ID, type MessageFilter } from "../../storage/types.js";
import type { EndpointHandler, RelayContext } from "./types.js";
import {
  UUID_ID,
  externalMessageId,
  integer,
  messageContent,
  messageOf,
  remoteMessageId,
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
    hasDshSession,
    onQueued,
    agent,
    deviceId,
    getAdapter,
    remoteManager,
    sending,
  } = ctx;

  return {
    async send(args, currentSession) {
      const targetDevice = deviceId(args.device_id);
      const isRemote = targetDevice !== LOCAL_DEVICE_ID;
      const selected = agent(args.agent);
      const external = text(args.external_session_id, "external_session_id");
      const content = messageContent(args.content);
      const deepThink =
        args.deep_think === undefined ? false : args.deep_think;
      if (typeof deepThink !== "boolean")
        throw new TypeError("deep_think 必须为布尔值");
      if (deepThink && selected !== "doubao")
        throw new TypeError("仅 doubao 支持深度思考开关（deep_think）");
      const rawRequestId =
        args.request_id === undefined ? null : text(args.request_id, "request_id");
      const requestMessageId = rawRequestId
        ? isRemote
          ? remoteMessageId(targetDevice, rawRequestId)
          : externalMessageId(rawRequestId)
        : null;
      if (requestMessageId && (args.subscribe_after_send || args.subscription_id))
        throw new TypeError("外部接力请求不能绑定关注");
      // 重试先查落库记录，即使当前环境不可用，也不重复投递。
      const previous = requestMessageId
        ? store.messages.get(requestMessageId)
        : null;
      if (previous) {
        if (
          previous.device_id !== targetDevice ||
          previous.agent !== selected ||
          previous.external_session_id !== external ||
          previous.content !== content
        )
          throw new TypeError("request_id 已用于不同目标或内容");
        return { message: previous, duplicate: true };
      }
      if (!isRemote && setup) await setup.requireReady(selected);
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
              ? store.bridge.route(selected, external, targetDevice)?.dsh_session_id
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
              store.bridge.route(selected, external, targetDevice) ?? {
                id: "",
                device_id: targetDevice,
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
          subscription.device_id !== targetDevice ||
          subscription.agent !== selected ||
          subscription.external_session_id !== external
        )
          throw new TypeError("订阅与消息目标不匹配");
      }

      const route = JSON.stringify([targetDevice, selected, external]);
      // requireReady 会让出执行权；在创建前再次检查，覆盖并发重试。
      const concurrent = requestMessageId
        ? store.messages.get(requestMessageId)
        : null;
      if (concurrent) {
        if (
          concurrent.device_id !== targetDevice ||
          concurrent.agent !== selected ||
          concurrent.external_session_id !== external ||
          concurrent.content !== content
        )
          throw new TypeError("request_id 已用于不同目标或内容");
        return { message: concurrent, duplicate: true };
      }

      const ownsLock = !sending.has(route);
      if (ownsLock) sending.add(route);
      try {
        const messageId =
          requestMessageId ??
          (isRemote ? `remote:${targetDevice}:${randomUUID()}` : randomUUID());
        const message = store.messages.create({
          id: messageId,
          device_id: targetDevice,
          agent: selected,
          external_session_id: external,
          subscription_id: subscriptionId,
          content,
          created_at: Date.now(),
        });
        const adapter = getAdapter(targetDevice, selected);
        let sendResult: SendResult;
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
            reason: `${isRemote ? "远程设备 " : ""}${selected} 不支持发送消息`,
          };
        } else {
          try {
            const snapshot = await adapter.snapshot(
              external,
              null,
              args.visible_only === true || isRemote ? { fresh: true } : undefined,
            );
            if (snapshot.closed) {
              if (bridge) {
                await bridge.closeSession(selected, external, targetDevice);
              } else if (!isRemote) {
                await subscriptions.closeSession(selected, external);
                await notifications.drain();
              }
              sendResult = {
                status: "rejected",
                reason: snapshot.send_reason ?? "外部会话不存在或已归档",
              };
            } else if (snapshot.check_error) {
              sendResult = {
                status: "rejected",
                reason: snapshot.check_error,
              };
            } else if (
              !isRemote &&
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
              const visibleOnly = args.visible_only === true || isRemote;
              const sendOpts =
                visibleOnly || selected === "doubao" || deepThink || isRemote
                  ? {
                      ...(visibleOnly ? { visibleOnly: true } : {}),
                      ...(deepThink ? { deepThink: true } : {}),
                      ...(isRemote
                        ? { messageId: rawRequestId ?? message.id }
                        : selected === "doubao"
                          ? { messageId: message.id }
                          : {}),
                    }
                  : undefined;
              sendResult = sendOpts
                ? await adapter.sendMessage(external, content, sendOpts)
                : await adapter.sendMessage(external, content);
            }
          } catch (error) {
            sendResult = isRemote
              ? { status: "unknown", error: `跨设备发送结果待核对：${messageOf(error)}` }
              : { status: "failed", error: messageOf(error) };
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
        // 排队的消息仅在本机尝试唤醒 channel 调度；远端队列由工作机 B 自行处理。
        if (!isRemote && sendResult.status === "queued") {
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
          if (!isRemote && !bridge && !requestMessageId)
            subscriptions.touch(selected, external);
          if (subscribeAfterSend) {
            try {
              const existingRoute = bridge
                ? store.bridge.route(selected, external, targetDevice)
                : null;
              const existingWatch = existingRoute
                ? store.bridge.live(existingRoute)
                : null;
              const subscribed = existingWatch
                ? { ok: true as const, subscription: existingWatch }
                : await (bridge ?? subscriptions).subscribe({
                    device_id: targetDevice,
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
          ...(subscriptionError
            ? { subscription_error: subscriptionError }
            : {}),
        };
      } finally {
        if (ownsLock) sending.delete(route);
      }
    },

    async start_visible_session(args) {
      if (deviceId(args.device_id) !== LOCAL_DEVICE_ID)
        throw new TypeError("首版不支持跨设备新建会话，仅支持向远端已有可见会话发送");
      const selected = agent(args.agent);
      if (selected !== "codex" && selected !== "agy" && selected !== "doubao")
        throw new TypeError("仅 codex、agy 与 doubao 支持可见新建入口");
      const cwd =
        selected === "doubao"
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
      const pendingTarget = selected === "doubao" ? "pending:doubao" : `pending:${cwd}`;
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
          : selected === "doubao" || UUID_ID.test(previous.external_session_id)
            ? previous.external_session_id
            : null;
        return {
          message: previous,
          duplicate: true,
          session_id: resolvedSessionId,
          project_name: null,
          delivery,
          title: title ?? null,
        };
      }
      const adapter = adapters.get(selected);
      if (!adapter.startVisibleSession)
        throw new TypeError("该 Agent 不支持可见新建");
      const message = store.messages.create({
        id: requestMessageId,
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
      };
    },

    async message_progress(args) {
      const targetDevice = deviceId(args.device_id);
      const rawRequestId = text(args.request_id, "request_id");
      const lookupId =
        targetDevice === LOCAL_DEVICE_ID
          ? externalMessageId(rawRequestId)
          : remoteMessageId(targetDevice, rawRequestId);
      const message = store.messages.get(lookupId) ?? store.messages.get(rawRequestId);
      if (!message || message.device_id !== targetDevice) return null;
      if (message.external_session_id.startsWith("pending:")) {
        return {
          device_id: message.device_id,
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
      const adapter = getAdapter(message.device_id, message.agent);
      if (!adapter.messageProgress)
        throw new TypeError("该 Agent 不支持消息进度查询");
      // 直接只读 Adapter；不经 inspect 的订阅触碰和通知排空。
      const progress = await adapter.messageProgress(
        message.external_session_id,
        {
          message_id: targetDevice === LOCAL_DEVICE_ID ? message.id : rawRequestId,
          content: message.content,
          external_ref: message.external_ref,
          created_at: message.created_at,
        },
      );
      return {
        device_id: message.device_id,
        agent: message.agent,
        external_session_id: message.external_session_id,
        message_id: message.id,
        delivery_status: message.status,
        observed_at: Date.now(),
        progress,
        acked_at: message.acked_at,
        ack_summary: message.ack_summary,
      };
    },

    async message_status(args) {
      const targetDevice = deviceId(args.device_id);
      const rawRequestId = text(args.request_id, "request_id");
      const lookupId =
        targetDevice === LOCAL_DEVICE_ID
          ? externalMessageId(rawRequestId)
          : remoteMessageId(targetDevice, rawRequestId);
      let message = store.messages.get(lookupId) ?? store.messages.get(rawRequestId);
      if (message && message.device_id !== targetDevice) message = null;
      if (
        message &&
        targetDevice !== LOCAL_DEVICE_ID &&
        (message.status === "unknown" || message.status === "queued" || message.status === "sending") &&
        remoteManager?.reconcileRemoteMessageStatus
      ) {
        const reconciled = await remoteManager
          .reconcileRemoteMessageStatus(targetDevice, rawRequestId, message.created_at)
          .catch(() => null);
        if (reconciled?.found && reconciled.status) {
          return {
            message,
            remote_reconciliation: reconciled,
          };
        }
        if (reconciled && !reconciled.found) {
          return {
            message,
            remote_reconciliation: reconciled,
          };
        }
      }
      return { message };
    },

    messages(args) {
      const options: MessageFilter = {
        limit:
          args.limit === undefined ? 50 : integer(args.limit, "limit", 1, 100),
      };
      if (args.device_id !== undefined && args.device_id !== null && args.device_id !== "")
        options.device_id = deviceId(args.device_id);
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
