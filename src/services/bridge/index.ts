import { randomUUID } from "node:crypto";
import type { AdapterRegistry } from "../../adapters/registry.js";
import type { AgentAdapter } from "../../adapters/types.js";
import {
  LOCAL_DEVICE_ID,
  type Agent,
  type EndReason,
  type RelayStore,
  type Result,
  type Subscription,
} from "../../storage/index.js";
import { cursor } from "../checks.js";
import {
  DshTargetError,
  type createDshSessions,
  type DshTarget,
} from "../dsh-sessions.js";
import type { DeliveryTransport } from "../notifications.js";
import type { Scheduler } from "../scheduler.js";
import type {
  ChangeResult,
  SubscribeInput,
  SubscribeResult,
} from "../subscriptions.js";
import { createTargetedNotifications } from "../targeted-notifications.js";
import { createBridgeDeliveryDrain } from "./delivery-drain.js";
import { DEFAULT_TOPIC, buildBatchFacts } from "./prompts.js";
import { createBridgeSchedulerSync } from "./scheduler-sync.js";

export type AdapterResolver = (deviceId: string, agent: Agent) => AgentAdapter;

function remoteErrorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

export function createBridgeService({
  store,
  adapters,
  resolveAdapter,
  scheduler,
  transport,
  createSession,
  observeTitle,
  onLocalPush,
  dshSessions,
  now = Date.now,
}: {
  dshSessions?: ReturnType<typeof createDshSessions>;
  store: RelayStore;
  adapters: AdapterRegistry;
  resolveAdapter?: AdapterResolver;
  scheduler: Scheduler;
  transport: DeliveryTransport & {
    idle(session: string): Promise<boolean>;
    // 仅来自宿主归档注册表；不能由 idle=false 或查询异常推断。
    archived?(session: string): boolean;
  };
  createSession: (context: {
    deviceId?: string;
    deviceName?: string | null;
    agent: Agent;
    externalSessionId: string;
    externalSessionTitle: string | null;
    type: "poll" | "push";
  }) => Promise<string>;
  observeTitle?: (
    agent: Agent,
    external: string,
    title: string | null | undefined,
    deviceId?: string,
  ) => void;
  onLocalPush?: (input: {
    event_id: string;
    agent: Agent;
    external_session_id: string;
    summary: string;
    result: Result;
    external_ref: string | null;
  }) => void;
  now?: () => number;
}) {
  const db = store.bridge;
  const subs = store.subscriptions;
  const getAdapter: AdapterResolver = (deviceId, agent) =>
    resolveAdapter
      ? resolveAdapter(deviceId, agent)
      : deviceId === LOCAL_DEVICE_ID
        ? adapters.get(agent)
        : (() => {
            throw new Error(`未配置远程设备传输代理：${deviceId}`);
          })();
  const targeted = dshSessions
    ? createTargetedNotifications({
        store: store.targetedNotifications,
        sessions: dshSessions,
        transport,
        now,
      })
    : null;
  const locks = new Map<string, Promise<unknown>>();
  let draining: Promise<void> | undefined;
  let reconciling:
    | Promise<{ created: number; deleted: number; errors: string[] }>
    | undefined;
  let reconcileAgain = false;

  const routeKey = (
    agent: Agent,
    external: string,
    deviceId = LOCAL_DEVICE_ID,
  ) => `${deviceId}/${agent}/${external}`;

  function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const pending = locks.get(key) ?? Promise.resolve();
    const work = pending.catch(() => {}).then(fn);
    locks.set(key, work);
    void work
      .finally(() => {
        if (locks.get(key) === work) locks.delete(key);
      })
      .catch(() => {});
    return work;
  }

  const conflict = (message: string): ChangeResult => ({
    ok: false as const,
    code: "conflict",
    message,
  });

  function view(s: Subscription) {
    const deviceId = s.device_id ?? LOCAL_DEVICE_ID;
    const b = db.route(s.agent, s.external_session_id, deviceId);
    return {
      ...s,
      device_id: deviceId,
      muted: !!b?.muted,
      check_interval_seconds: s.selected_interval_seconds,
      pending_events: b ? db.pending(b.id).length : 0,
      decision_batch: b ? db.open(b.id) : null,
    };
  }

  const { cancel, end, expire, schedule, reconcileRun } =
    createBridgeSchedulerSync({ store, scheduler, now });

  const drainRun = createBridgeDeliveryDrain({
    store,
    scheduler,
    transport,
    createSession,
    cancel,
    now,
  });

  async function ensureRoute(
    agent: Agent,
    external: string,
    session?: string | null,
    kind: "poll" | "push" = "push",
    title: string | null = null,
    deviceId = LOCAL_DEVICE_ID,
  ) {
    let b = db.ensure(agent, external, session ?? null, deviceId);
    if (!b.dsh_session_id) {
      const deviceName =
        deviceId !== LOCAL_DEVICE_ID
          ? (store.remote.peers.getByRemoteDeviceId(deviceId)?.name ?? deviceId)
          : null;
      const id =
        session ??
        (await createSession({
          deviceId,
          deviceName,
          agent,
          externalSessionId: external,
          externalSessionTitle: title,
          type: kind,
        }));
      db.bind(b.id, id);
      b = db.route(agent, external, deviceId)!;
    }
    return b;
  }

  function validateInterval(value: number) {
    if (!Number.isSafeInteger(value) || value < 60 || value > 86400)
      throw new TypeError("检查间隔必须为 60～86400 秒");
  }

  async function planUnlocked(id: string, seconds: number) {
    validateInterval(seconds);
    const s = subs.get(id);
    if (!s)
      return { ok: false as const, code: "not_found", message: "订阅不存在" };
    if ((await expire(s)) || s.status !== "active")
      return conflict("关注已结束或暂停");
    if (seconds * 1000 > s.hard_expires_at - now())
      return conflict("频率超过剩余关注期");
    await cancel(s);
    subs.update({
      id,
      expected_status: "active",
      patch: {
        selected_interval_seconds: seconds,
        check_interval_seconds: s.type === "poll" ? seconds : null,
        planning_state: db.open(
          db.route(s.agent, s.external_session_id, s.device_id)!.id,
        )
          ? "deciding"
          : "ready",
        updated_at: now(),
      },
    });
    await schedule(subs.get(id)!);
    return { ok: true as const, subscription: subs.get(id)! };
  }

  const service = {
    view,
    routes(after: string, limit: number, deviceId?: string) {
      const page = db.routePage(after, limit, deviceId);
      return {
        ...page,
        items: page.items.map((route) => ({
          ...route,
          kind: "route" as const,
          muted: !!route.muted,
          subscription: db.live(route) ? view(db.live(route)!) : null,
          pending_events: db.pending(route.id).length,
          decision_batch: db.open(route.id),
        })),
      };
    },
    async subscribe(
      input: SubscribeInput & { topic?: string; request_planning?: boolean },
    ): Promise<SubscribeResult> {
      const deviceId = input.device_id ?? LOCAL_DEVICE_ID;
      let shouldDrain = false;
      const outcome: SubscribeResult = await serial(
        routeKey(input.agent, input.external_session_id, deviceId),
        async (): Promise<SubscribeResult> => {
          const topic = input.topic?.trim() || DEFAULT_TOPIC;
          if (topic.length > 1000) throw new TypeError("关注主题最多1000字");
          if (input.check_interval_seconds !== undefined)
            validateInterval(input.check_interval_seconds);
          let b = db.route(input.agent, input.external_session_id, deviceId);
          let current = b ? db.live(b) : null;
          if (current && (await expire(current))) current = null;
          if (current) {
            if (current.topic !== topic)
              return {
                ok: false as const,
                code: "conflict",
                message:
                  "同一外部会话已有不同关注主题；请选择继续原主题或明确停止后重新关注",
              };
            if (
              input.dsh_session_id &&
              input.dsh_session_id !== b?.dsh_session_id
            )
              return {
                ok: false as const,
                code: "conflict",
                message: "活跃关注已绑定其他接收会话，不能抢占",
              };
            db.mute(b!.id, false);
            return { ok: true as const, subscription: subs.get(current.id)! };
          }
          const adapter = getAdapter(deviceId, input.agent);
          if (!adapter.capabilities().snapshot)
            return {
              ok: false as const,
              code: "unsupported",
              message: "不支持查阅会话",
            };
          const base =
            input.baseline_snapshot ??
            (await adapter.snapshot(input.external_session_id));
          if (base.check_error) throw new Error(base.check_error);
          if (base.closed)
            return {
              ok: false as const,
              code: "session_closed",
              message: "外部会话已关闭",
            };
          b = await ensureRoute(
            input.agent,
            input.external_session_id,
            input.dsh_session_id,
            input.type,
            base.title,
            deviceId,
          );
          if (input.dsh_session_id && input.dsh_session_id !== b.dsh_session_id) {
            db.bind(b.id, input.dsh_session_id);
            b = db.route(input.agent, input.external_session_id, deviceId)!;
          }
          const time = now();
          const sub = subs.create({
            id: input.id ?? randomUUID(),
            device_id: deviceId,
            owner: "local",
            type: input.type,
            agent: input.agent,
            external_session_id: input.external_session_id,
            dsh_session_id: b.dsh_session_id,
            external_session_title: base.title,
            external_cwd: deviceId === LOCAL_DEVICE_ID ? base.cwd : null,
            topic,
            planning_state: input.check_interval_seconds ? "ready" : "pending",
            selected_interval_seconds: input.check_interval_seconds ?? null,
            check_interval_seconds:
              input.type === "poll"
                ? (input.check_interval_seconds ?? 60)
                : null,
            max_lifetime_seconds: 86400,
            idle_timeout_seconds: 86400,
            max_consecutive_failures: input.max_consecutive_failures ?? 3,
            cursor: base.cursor ? { ...base.cursor } : null,
            created_at: time,
            updated_at: time,
          });
          db.mute(b.id, false);
          if (input.check_interval_seconds) {
            try {
              await schedule(sub);
            } catch {
              /* 对账补建。 */
            }
          } else if (input.request_planning !== false) {
            db.append(
              b,
              {
                id: `plan:${sub.id}`,
                subscription_id: sub.id,
                kind: "planning",
                body: "请根据用户意图选择并告知检查频率，调用 relay_plan。",
              },
              time,
            );
          }
          shouldDrain = true;
          return { ok: true as const, subscription: subs.get(sub.id)! };
        },
      );
      if (shouldDrain && outcome.ok) {
        await service.drain();
        return {
          ok: true as const,
          subscription: subs.get(outcome.subscription.id) ?? outcome.subscription,
        };
      }
      return outcome;
    },
    async plan(id: string, seconds: number) {
      validateInterval(seconds);
      const initial = subs.get(id);
      if (!initial)
        return { ok: false as const, code: "not_found", message: "订阅不存在" };
      return serial(
        routeKey(initial.agent, initial.external_session_id, initial.device_id),
        () => planUnlocked(id, seconds),
      );
    },
    async check(id: string, deliveredToModel = true) {
      const initial = subs.get(id);
      if (!initial) return { status: "not_found" };
      let shouldDrain = false;
      const result = await serial(
        routeKey(initial.agent, initial.external_session_id, initial.device_id),
        async () => {
          let s = subs.get(id);
          if (!s) return { status: "not_found" };
          if (await expire(s)) return { status: "inactive" };
          if (s.status !== "active") return { status: "inactive" };
          const deviceId = s.device_id ?? LOCAL_DEVICE_ID;
          const b = db.route(s.agent, s.external_session_id, deviceId)!;
          // 远程设备手动断开或暂时不可达时暂停检查，不递增 consecutive_failures，保留 24h 硬截止。
          if (deviceId !== LOCAL_DEVICE_ID) {
            const peer = store.remote.peers.getByRemoteDeviceId(deviceId);
            if (!peer || peer.status === "credential_revoked") {
              await end(
                s,
                "credential_revoked",
                "远程设备配对凭证已失效，已停止关注。",
              );
              shouldDrain = true;
              return { status: "credential_revoked" };
            }
            if (peer.status === "disconnected") {
              return {
                status: "device_unreachable",
                error: "远程设备已手动断开，暂停检查（保留原游标与 24h 截止）",
              };
            }
          }
          try {
            const adapter = getAdapter(deviceId, s.agent);
            if (!adapter.incremental)
              throw new Error("Adapter 不支持完整增量读取");
            const page = await adapter.incremental(
              s.external_session_id,
              cursor(s.cursor),
            );
            s = subs.get(id)!;
            if ((await expire(s)) || s.status !== "active")
              return { status: "inactive" };
            if (page.closed) {
              await end(s, "session_closed", "外部会话已关闭");
              shouldDrain = true;
              return { status: "closed" };
            }
            if (deviceId === LOCAL_DEVICE_ID) observeTitle?.(s.agent, s.external_session_id, page.title);
            else observeTitle?.(s.agent, s.external_session_id, page.title, deviceId);
            db.commitRead(
              id,
              page.cursor ? { ...page.cursor } : null,
              page.events.flatMap((e) => {
                const chunks = [];
                for (
                  let offset = 0;
                  offset < Math.max(1, e.text.length);
                  offset += 4000
                )
                  chunks.push({
                    id: `history:${b.id}:${e.id}:${offset}`,
                    kind: e.kind,
                    body: e.text.slice(offset, offset + 4000),
                  });
                return chunks;
              }),
              b,
              now(),
            );
            const batch = db.prepare(b, s, now());
            if (batch) {
              await cancel(s);
              if (deliveredToModel) db.state(batch.id, "delivered", now());
              else shouldDrain = true;
              return {
                status: "events",
                topic: s.topic,
                ...buildBatchFacts(db, batch),
                has_more:
                  page.has_more ||
                  db.visiblePending(b.id).length >
                    db.visibleEvents(batch.id).length,
              };
            }
            return { status: "unchanged", events: [], has_more: page.has_more };
          } catch (error) {
            s = subs.get(id)!;
            if ((await expire(s)) || s.status !== "active")
              return { status: "inactive" };
            const code = remoteErrorCode(error);
            const message =
              error instanceof Error ? error.message : String(error);
            if (deviceId !== LOCAL_DEVICE_ID && code === "credential_revoked") {
              await end(
                s,
                "credential_revoked",
                `远程设备配对已撤销：${message}`,
              );
              shouldDrain = true;
              return { status: "credential_revoked", error: message };
            }
            if (
              deviceId !== LOCAL_DEVICE_ID &&
              (code === "remote_unreachable" ||
                code === "gate_closed_or_tunnel_down" ||
                code === "timeout" ||
                code === "connection_refused" ||
                code === "dns_error" ||
                code === "unreachable_need_tunnel")
            ) {
              subs.update({
                id,
                expected_status: "active",
                patch: {
                  last_check_status: "error",
                  last_check_error: `远程设备暂时不可达（不计入失败阈值）：${message}`.slice(
                    0,
                    1000,
                  ),
                  last_checked_at: now(),
                  updated_at: now(),
                },
              });
              return { status: "device_unreachable", error: message };
            }
            const count = s.consecutive_failures + 1;
            subs.update({
              id,
              expected_status: "active",
              patch: {
                consecutive_failures: count,
                last_check_status: "error",
                last_check_error: message.slice(0, 1000),
                last_checked_at: now(),
                updated_at: now(),
              },
            });
            if (count >= s.max_consecutive_failures) {
              await end(s, "unreachable", `连续检查失败达到阈值：${message}`);
              shouldDrain = true;
            }
            return { status: "check_failed", error: message };
          }
        },
      );
      if (shouldDrain) await service.drain();
      return result;
    },
    async decide(input: {
      batch_id: string;
      decision_version: number;
      subscription_id?: string;
      decision: "continue" | "end" | "needs_user";
      check_interval_seconds?: number;
    }) {
      const initialBatch = db.batch(input.batch_id);
      if (
        !initialBatch ||
        initialBatch.version !== input.decision_version ||
        (input.subscription_id !== undefined &&
          input.subscription_id !== initialBatch.subscription_id)
      )
        return conflict("批次或执行版本不匹配");
      const initialRoute = db.routeById(initialBatch.bridge_id);
      if (!initialRoute) return conflict("批次路由不存在");
      let shouldDrain = false;
      const result = await serial(
        routeKey(initialRoute.agent, initialRoute.external_session_id, initialRoute.device_id),
        async () => {
          const batch = db.batch(input.batch_id);
          if (
            !batch ||
            batch.version !== input.decision_version ||
            (input.subscription_id !== undefined &&
              input.subscription_id !== batch.subscription_id)
          )
            return conflict("批次或执行版本不匹配");
          const b = db.routeById(batch.bridge_id);
          if (!b) return conflict("批次路由不存在");
          if (
            batch.state === "muted" ||
            (b.muted &&
              db.events(batch.id).some((event) => event.kind === "push"))
          )
            return conflict("批次中的push已屏蔽，解除屏蔽后再处理");
          if (batch.state === "processed")
            return { ok: true as const, duplicate: true };
          const s = batch.subscription_id
            ? subs.get(batch.subscription_id)
            : null;
          const live = db.live(b);
          // 原批次ID和版本已在入口校验。旧批次可消费自己的事实，不能结束、暂停
          // 或重新规划已推进版本的关注；屏蔽恢复和待人工处理均遵守同一边界。
          if (
            (live && batch.subscription_id !== live.id) ||
            (s && s.decision_version > batch.version)
          ) {
            db.acknowledge(batch.id, now());
            shouldDrain = true;
            return { ok: true as const, stale_processing_only: true };
          }
          if (s && s.decision_version !== batch.version)
            return conflict("关注执行版本已变化");
          if (input.check_interval_seconds !== undefined)
            validateInterval(input.check_interval_seconds);
          if (
            input.decision === "end" &&
            db.visiblePending(b.id).length > db.visibleEvents(batch.id).length
          )
            return conflict(
              "还有增量事件待处理，请先continue确认本批再读取后续批次",
            );
          db.acknowledge(batch.id, now());
          if (s && s.status !== "ended" && !(await expire(s))) {
            if (input.decision === "end") await end(s, "completed");
            else {
              subs.update({
                id: s.id,
                expected_status: s.status,
                patch: {
                  planning_state: s.selected_interval_seconds
                    ? "ready"
                    : "pending",
                  ...(input.decision === "needs_user"
                    ? { status: "paused" as const }
                    : {}),
                  updated_at: now(),
                },
              });
              if (input.check_interval_seconds !== undefined)
                await planUnlocked(s.id, input.check_interval_seconds);
              else {
                try {
                  await schedule(subs.get(s.id)!);
                } catch {
                  /* 对账补建。 */
                }
              }
            }
          }
          shouldDrain = true;
          return { ok: true as const };
        },
      );
      if (shouldDrain) await service.drain();
      return result;
    },
    async push(
      input: DshTarget & {
        agent: Agent;
        external_session_id: string;
        request_id: string;
        summary: string;
        result: string;
        external_ref?: string | null;
      },
    ) {
      return serial(`push:${input.request_id}`, async () => {
        const explicit =
          input.dsh_session_id !== undefined ||
          input.dsh_session_name !== undefined;
        if (explicit) {
          if (db.event(`push:${input.request_id}`))
            throw new DshTargetError(
              "request_conflict",
              "request_id 已用于默认通知，请确认目标；新发送使用新 request_id",
            );
          if (!targeted)
            throw new DshTargetError(
              "target_unavailable",
              "当前宿主不支持指定 DSH 会话",
            );
          const result = await targeted.accept(input);
          await service.drain();
          return {
            ...result,
            delivery_status: store.targetedNotifications.get(input.request_id)!
              .state,
          };
        }
        const accepted = await serial(
          routeKey(input.agent, input.external_session_id),
          async () => {
            if (store.targetedNotifications.get(input.request_id))
              throw new DshTargetError(
                "request_conflict",
                "request_id 已用于定向消息，重试必须指定原目标",
              );
            const previous = db.event(`push:${input.request_id}`);
            if (previous) {
              const route = db.routeById(previous.bridge_id);
              if (
                route?.agent !== input.agent ||
                route.external_session_id !== input.external_session_id
              )
                throw new TypeError("request_id 已绑定其他外部会话");
            }
            const b = await ensureRoute(
              input.agent,
              input.external_session_id,
              undefined,
              "push",
              null,
              LOCAL_DEVICE_ID,
            );
            const sub = db.live(b);
            const created = db.append(
              b,
              {
                id: `push:${input.request_id}`,
                subscription_id: sub?.id,
                kind: "push",
                body: JSON.stringify({
                  summary: input.summary,
                  result: input.result,
                  external_ref: input.external_ref ?? null,
                }),
              },
              now(),
            );
            if (created && onLocalPush) {
              try {
                onLocalPush({
                  event_id: input.request_id,
                  agent: input.agent,
                  external_session_id: input.external_session_id,
                  summary: input.summary,
                  result: input.result as Result,
                  external_ref: input.external_ref ?? null,
                });
              } catch {
                /* 远端 Outbox 扇出失败不影响本机通知接收。 */
              }
            }
            if (sub && created && !b.muted) {
              await cancel(sub);
              if (!(await expire(sub)))
                subs.update({
                  id: sub.id,
                  expected_status: sub.status,
                  patch: { planning_state: "deciding", updated_at: now() },
                });
            }
            return {
              accepted: true,
              duplicate: !created,
              subscription_id: sub?.id ?? null,
              bridge_id: b.id,
              fallback_dsh_session_id: b.dsh_session_id,
            };
          },
        );
        await service.drain();
        return {
          accepted: accepted.accepted,
          duplicate: accepted.duplicate,
          subscription_id: accepted.subscription_id,
          dsh_session_id:
            db.routeById(accepted.bridge_id)?.dsh_session_id ??
            accepted.fallback_dsh_session_id,
        };
      });
    },
    // 主控 A 领取远端 Outbox 通知落入本机桥梁（带 remote_outbox 命名空间防重，绝不触发本机 Outbox 扇出以防回环）。
    async pushRemoteOutbox(input: {
      device_id: string;
      epoch: string;
      event_id: string;
      agent: Agent;
      external_session_id: string;
      summary: string;
      result: string;
      external_ref?: string | null;
      gap_warning?: string | null;
    }) {
      const eventKey = `remote_outbox:${input.device_id}:${input.epoch}:${input.event_id}`;
      const outcome = await serial(
        routeKey(input.agent, input.external_session_id, input.device_id),
        async () => {
          const b = await ensureRoute(
            input.agent,
            input.external_session_id,
            undefined,
            "push",
            null,
            input.device_id,
          );
          const sub = db.live(b);
          const created = db.append(
            b,
            {
              id: eventKey,
              subscription_id: sub?.id,
              kind: "push",
              body: JSON.stringify({
                remote_device_id: input.device_id,
                summary: input.summary,
                result: input.result,
                external_ref: input.external_ref ?? null,
                ...(input.gap_warning ? { gap_warning: input.gap_warning } : {}),
              }),
            },
            now(),
          );
          if (sub && created && !b.muted) {
            await cancel(sub);
            if (!(await expire(sub)))
              subs.update({
                id: sub.id,
                expected_status: sub.status,
                patch: { planning_state: "deciding", updated_at: now() },
              });
          }
          return {
            accepted: true,
            duplicate: !created,
            bridge_id: b.id,
            dsh_session_id: b.dsh_session_id,
          };
        },
      );
      await service.drain();
      return outcome;
    },
    async revokeDevice(
      deviceId: string,
      reason: EndReason = "credential_revoked",
      summary = "远程设备配对已撤销或移除，已停止对应远程关注。",
    ) {
      const list = subs.listLiveByDevice(deviceId);
      for (const s of list) {
        await serial(
          routeKey(s.agent, s.external_session_id, s.device_id),
          async () => {
            const current = subs.get(s.id);
            if (current && current.status !== "ended") {
              await end(current, reason, summary);
            }
          },
        );
      }
      if (list.length > 0) await service.drain();
      return list.length;
    },
    async stop(id: string) {
      const initial = subs.get(id);
      if (!initial)
        return { ok: false as const, code: "not_found", message: "订阅不存在" };
      return serial(
        routeKey(initial.agent, initial.external_session_id, initial.device_id),
        async () => {
          const s = subs.get(id);
          if (!s)
            return {
              ok: false as const,
              code: "not_found",
              message: "订阅不存在",
            };
          await end(s, "user_stopped");
          return { ok: true as const, subscription: subs.get(id)! };
        },
      );
    },
    async pause(id: string) {
      const initial = subs.get(id);
      if (!initial)
        return { ok: false as const, code: "not_found", message: "订阅不存在" };
      return serial(
        routeKey(initial.agent, initial.external_session_id, initial.device_id),
        async () => {
          const s = subs.get(id);
          if (!s)
            return {
              ok: false as const,
              code: "not_found",
              message: "订阅不存在",
            };
          if ((await expire(s)) || s.status !== "active")
            return conflict("关注不活跃");
          await cancel(s);
          subs.update({
            id,
            expected_status: "active",
            patch: { status: "paused", updated_at: now() },
          });
          return { ok: true as const, subscription: subs.get(id)! };
        },
      );
    },
    async resume(id: string) {
      const initial = subs.get(id);
      if (!initial)
        return { ok: false as const, code: "not_found", message: "订阅不存在" };
      const updated = await serial(
        routeKey(initial.agent, initial.external_session_id, initial.device_id),
        async () => {
          const s = subs.get(id);
          if (!s)
            return {
              ok: false as const,
              code: "not_found",
              message: "订阅不存在",
            };
          if ((await expire(s)) || s.status !== "paused")
            return conflict("关注不处于暂停状态");
          subs.update({
            id,
            expected_status: "paused",
            patch: {
              status: "active",
              planning_state: s.selected_interval_seconds ? "ready" : "pending",
              updated_at: now(),
            },
          });
          db.mute(db.route(s.agent, s.external_session_id, s.device_id)!.id, false);
          return { ok: true as const, subscription: subs.get(id)! };
        },
      );
      if (!updated.ok) return updated;
      await service.reconcile();
      return { ok: true as const, subscription: subs.get(id)! };
    },
    async mute(
      agent: Agent,
      external: string,
      muted: boolean,
      deviceId = LOCAL_DEVICE_ID,
    ) {
      return serial(routeKey(agent, external, deviceId), async () => {
        const b = db.route(agent, external, deviceId);
        if (!b) return conflict("会话路由不存在");
        db.mute(b.id, muted);
        if (muted)
          for (const batch of db.routeBatches(b.id)) {
            if (batch.recovery_schedule_id && batch.dsh_session_id)
              try {
                await scheduler.delete({
                  id: batch.recovery_schedule_id,
                  sessionId: batch.dsh_session_id,
                });
              } catch {
                /* 对账重试 */
              }
          }
        return { ok: true as const, muted };
      });
    },
    async closeSession(
      agent: Agent,
      external: string,
      deviceId = LOCAL_DEVICE_ID,
    ) {
      const closed = await serial(routeKey(agent, external, deviceId), async () => {
        const b = db.route(agent, external, deviceId);
        if (!b) return 0;
        const s = db.live(b);
        if (!s) return 0;
        await end(
          s,
          "session_closed",
          `外部会话 ${s.external_session_title ?? s.external_session_id} 已归档或删除`,
        );
        return 1;
      });
      if (closed > 0) await service.drain();
      return closed;
    },
    async inspect(
      agent: Agent,
      external: string,
      deviceId = LOCAL_DEVICE_ID,
    ) {
      const snapshot = await getAdapter(deviceId, agent).snapshot(external);
      if (snapshot.check_error) throw new Error(snapshot.check_error);
      if (snapshot.closed) await service.closeSession(agent, external, deviceId);
      else if (deviceId === LOCAL_DEVICE_ID) observeTitle?.(agent, external, snapshot.title);
      else observeTitle?.(agent, external, snapshot.title, deviceId);
      const observedAt = now();
      return {
        ...snapshot,
        device_id: deviceId,
        observed_at: observedAt,
        last_activity_age_seconds:
          snapshot.closed || snapshot.last_activity_at == null
            ? null
            : Math.max(
                0,
                Math.floor((observedAt - snapshot.last_activity_at) / 1000),
              ),
      };
    },
    async updateMaxFailures(
      id: string,
      maxConsecutiveFailures: number,
    ): Promise<ChangeResult> {
      const initial = subs.get(id);
      if (!initial)
        return { ok: false, code: "not_found", message: "订阅不存在" };
      return serial(
        routeKey(initial.agent, initial.external_session_id, initial.device_id),
        async () => {
          const current = subs.get(id);
          if (!current)
            return { ok: false, code: "not_found", message: "订阅不存在" };
          if (current.status === "ended") return conflict("订阅已结束");
          subs.update({
            id,
            expected_status: current.status,
            patch: {
              max_consecutive_failures: maxConsecutiveFailures,
              updated_at: now(),
            },
          });
          return { ok: true, subscription: subs.get(id)! };
        },
      );
    },
    async deleteSubscription(id: string): Promise<ChangeResult> {
      const initial = subs.get(id);
      if (!initial)
        return { ok: false, code: "not_found", message: "订阅不存在" };
      return serial(
        routeKey(initial.agent, initial.external_session_id, initial.device_id),
        async () => {
          const current = subs.get(id);
          if (!current)
            return { ok: false, code: "not_found", message: "订阅不存在" };
          await cancel(current);
          for (const openBatch of db.openBatchesForSubscription(id)) {
            if (openBatch.recovery_schedule_id && openBatch.dsh_session_id) {
              try {
                await scheduler.delete({
                  id: openBatch.recovery_schedule_id,
                  sessionId: openBatch.dsh_session_id,
                });
              } catch {
                /* 对账时清理孤儿恢复任务 */
              }
            }
          }
          store.deleteSubscription({ id });
          return { ok: true, subscription: current };
        },
      );
    },
    batch(id: string) {
      const batch = db.batch(id);
      if (!batch) return { status: "not_found" };
      const route = db.routeById(batch.bridge_id);
      if (
        batch.state === "muted" ||
        (route?.muted && db.events(id).some((event) => event.kind === "push"))
      )
        return {
          status: "muted",
          batch_id: id,
          decision_version: batch.version,
          events: [],
        };
      if (batch.state === "processed")
        return {
          status: "processed",
          batch_id: id,
          decision_version: batch.version,
          events: [],
        };
      return { status: batch.state, ...buildBatchFacts(db, batch) };
    },
    drain() {
      if (!draining)
        draining = drainRun()
          .then(() => targeted?.drain())
          .finally(() => {
            draining = undefined;
          });
      return draining;
    },
    recover() {
      db.recover();
      store.targetedNotifications.recover();
    },
    // 单飞串行化对账：进行中再次触发时合并为一次紧随其后的补跑，避免并发重复建定时任务。
    reconcile() {
      if (reconciling) {
        reconcileAgain = true;
        return reconciling;
      }
      reconciling = (async () => {
        let last = { created: 0, deleted: 0, errors: [] as string[] };
        try {
          do {
            reconcileAgain = false;
            last = await reconcileRun();
          } while (reconcileAgain);
          return last;
        } finally {
          reconciling = undefined;
        }
      })();
      return reconciling;
    },
  };
  return service;
}

export type BridgeService = ReturnType<typeof createBridgeService>;
