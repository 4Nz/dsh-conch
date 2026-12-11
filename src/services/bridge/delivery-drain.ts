import type { Agent, RelayStore, Subscription } from "../../storage/index.js";
import type { DeliveryTransport } from "../notifications.js";
import type { Scheduler } from "../scheduler.js";
import { buildDeliveryNotice } from "./prompts.js";

export function createBridgeDeliveryDrain({
  store,
  scheduler,
  transport,
  createSession,
  cancel,
  now,
}: {
  store: RelayStore;
  scheduler: Scheduler;
  transport: DeliveryTransport & {
    idle(session: string): Promise<boolean>;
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
  cancel: (s: Subscription) => Promise<void>;
  now: () => number;
}) {
  const db = store.bridge;
  const subs = store.subscriptions;

  return async function drainRun() {
    for (let b of db.routes()) {
      if (!b.dsh_session_id) continue;
      let batch = db.open(b.id);
      if (batch?.state === "unknown") {
        const confirmed = await transport
          .confirm(
            batch.dsh_session_id ?? b.dsh_session_id,
            buildDeliveryNotice(db, subs, b, batch),
          )
          .catch(() => "unknown" as const);
        if (confirmed === "unknown") continue;
        db.state(
          batch.id,
          confirmed === "delivered" ? "delivered" : "pending",
          now(),
          null,
          "unknown",
        );
        batch = db.batch(batch.id);
      }
      const standalonePush =
        !db.live(b) &&
        !b.muted &&
        db
          .pending(b.id)
          .some((event) => event.kind === "push" && event.batch_id === null);
      // 新通知不能无限等待已结束关注的旧确认。保留原批次和事件，转人工核对，
      // 不伪造 processed、不重放旧内容，也不改变 unknown 的先核对规则。
      if (standalonePush && batch?.state === "delivered") {
        if (
          !db.state(
            batch.id,
            "needs_attention",
            now(),
            "当前无活跃关注；旧批次已送达但未确认处理，保留待人工核对以允许新通知投递",
            "delivered",
          )
        )
          continue;
        if (batch.recovery_schedule_id && batch.dsh_session_id) {
          try {
            await scheduler.delete({
              id: batch.recovery_schedule_id,
              sessionId: batch.dsh_session_id,
            });
          } catch {
            /* 对账继续清理旧恢复提醒。 */
          }
        }
        batch = null;
      }
      if (batch && !["pending", "exhausted"].includes(batch.state)) continue;
      // 仅未绑定批次的新 push 可换接收者；已有批次始终保留原投递目标。
      if (standalonePush && !batch && b.dsh_session_id && transport.archived) {
        const previousSession = b.dsh_session_id;
        try {
          if (transport.archived(previousSession)) {
            const replacement = await createSession({
              deviceId: b.device_id,
              deviceName:
                b.device_id !== "local"
                  ? (store.remote.peers.getByRemoteDeviceId(b.device_id)?.name ?? b.device_id)
                  : null,
              agent: b.agent,
              externalSessionId: b.external_session_id,
              externalSessionTitle: null,
              type: "push",
            });
            const latest = db.routeById(b.id);
            // 创建期间可能显式重绑、重新关注、屏蔽或解除归档，不覆盖新的选择。
            if (
              !latest ||
              latest.dsh_session_id !== previousSession ||
              latest.muted ||
              db.live(latest) ||
              !transport.archived(previousSession)
            )
              continue;
            db.bind(b.id, replacement);
            b = db.routeById(b.id)!;
          }
        } catch {
          // 查询或创建失败时保留事件，下轮重试，不推断归档。
          continue;
        }
      }
      if (batch?.retry_at && batch.retry_at > now()) continue;
      if (!b.dsh_session_id) continue;
      if (
        !(await transport
          .idle(batch?.dsh_session_id ?? b.dsh_session_id)
          .catch(() => false))
      )
        continue;
      batch ??= db.prepare(b, db.live(b), now());
      if (!batch) continue;
      if (batch.attempts >= 3) {
        db.state(
          batch.id,
          "exhausted",
          now(),
          "投递失败达到上限；事件保留，可由检查工具人工处理",
        );
        continue;
      }
      const s = db.live(b);
      if (s) await cancel(s);
      if (!db.state(batch.id, "delivering", now(), null, "pending")) continue;
      let result;
      try {
        result = await transport.deliver(
          batch.dsh_session_id ?? b.dsh_session_id,
          buildDeliveryNotice(db, subs, b, batch),
        );
      } catch {
        result = { status: "unknown" as const };
      }
      db.state(
        batch.id,
        result.status === "failed" ? "pending" : result.status,
        now(),
        result.error ?? null,
        "delivering",
      );
    }
  };
}
