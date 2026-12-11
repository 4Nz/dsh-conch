import type { EndReason, RelayStore, Subscription } from "../../storage/index.js";
import type { Scheduler } from "../scheduler.js";
import { hasLegacyMarker, parseV2Marker, v2Marker } from "../schedule-marker.js";
import { buildCheckPrompt, buildRecoveryPrompt } from "./prompts.js";

export function createBridgeSchedulerSync({
  store,
  scheduler,
  now,
}: {
  store: RelayStore;
  scheduler: Scheduler;
  now: () => number;
}) {
  const db = store.bridge;
  const subs = store.subscriptions;

  async function cancel(s: Subscription) {
    if (!s.schedule_task_id || !s.dsh_session_id) return;
    try {
      await scheduler.delete({
        id: s.schedule_task_id,
        sessionId: s.dsh_session_id,
      });
      const current = subs.get(s.id);
      if (current && current.status !== "ended") {
        subs.update({
          id: s.id,
          expected_status: current.status,
          patch: { schedule_task_id: null, updated_at: now() },
        });
      }
    } catch {
      /* 保留标识，维护时重试。 */
    }
  }

  async function end(s: Subscription, reason: EndReason, summary?: string) {
    if (s.status === "ended") return;
    // 先尝试删除宿主定时任务并清空 schedule_task_id，再转入 ended 终态；删除失败仍结束订阅，留待对账回收。
    await cancel(s);
    const current = subs.get(s.id);
    if (!current || current.status === "ended") return;
    subs.update({
      id: current.id,
      expected_status: current.status,
      patch: {
        status: "ended",
        end_reason: reason,
        ended_at: now(),
        updated_at: now(),
      },
    });
    if (summary) {
      const b = db.route(current.agent, current.external_session_id, current.device_id);
      if (b) {
        db.append(
          b,
          {
            id: `end:${current.id}`,
            subscription_id: current.id,
            kind: "end",
            body: summary,
          },
          now(),
        );
      }
    }
  }

  async function expire(s: Subscription) {
    if (s.status !== "ended" && now() >= s.hard_expires_at) {
      await end(
        s,
        "expired",
        "关注已达固定 24 小时上限，已停止检查；外部任务不受影响。",
      );
      return true;
    }
    return s.status === "ended";
  }

  async function schedule(s: Subscription, recovery = false) {
    if (
      s.status !== "active" ||
      (!recovery &&
        (s.planning_state !== "ready" ||
          !s.selected_interval_seconds ||
          db.open(db.route(s.agent, s.external_session_id, s.device_id)!.id))) ||
      !s.dsh_session_id ||
      now() >= s.hard_expires_at
    )
      return;
    const task = await scheduler.create({
      sessionId: s.dsh_session_id,
      title:
        `Agent Relay：${s.external_session_title ?? s.external_session_id}`.slice(
          0,
          120,
        ),
      everySeconds: recovery ? 300 : s.selected_interval_seconds!,
      deadline: s.hard_expires_at,
      prompt: buildCheckPrompt(s),
    });
    if (
      !subs.update({
        id: s.id,
        expected_status: "active",
        patch: { schedule_task_id: task, updated_at: now() },
      })
    )
      await scheduler.delete({ sessionId: s.dsh_session_id, id: task });
  }

  async function reconcileRun() {
    const report = { created: 0, deleted: 0, errors: [] as string[] };
    let tasks;
    try {
      tasks = await scheduler.catalog();
    } catch (error) {
      report.errors.push(String(error));
      for (const b of db.routes()) {
        const s = db.live(b);
        if (s) await expire(s);
      }
      return report;
    }
    const wanted = new Set<string>();
    // 恢复提醒属于批次本身，关注已结束或从未创建也不会失去恢复入口；但所属订阅已删除的孤儿批次须及时收敛，避免阻塞同路由新关注。
    for (const route of db.routes()) {
      const batch = db.open(route.id);
      if (!batch) continue;
      if (batch.subscription_id && !subs.get(batch.subscription_id)) {
        db.state(
          batch.id,
          "needs_attention",
          now(),
          "所属订阅已不存在，批次已收敛以解除路由阻塞",
          batch.state,
        );
        continue;
      }
      if (now() - batch.created_at >= 86400000) {
        db.state(
          batch.id,
          ["unknown", "delivering"].includes(batch.state)
            ? "unknown_attention"
            : "needs_attention",
          now(),
          "批次恢复窗口已结束，保留未确认事件待人工处理",
          batch.state,
        );
        continue;
      }
      if (now() - batch.created_at < 300000) continue;
      const session = batch.dsh_session_id ?? route.dsh_session_id;
      if (!session) continue;
      const marker = v2Marker(`batch:${batch.id}`);
      const existing = tasks.find(
        (t) =>
          t.status === "active" &&
          t.sessionId === session &&
          t.prompt.startsWith(marker),
      );
      if (existing) {
        wanted.add(existing.id);
        db.recoveryTask(batch.id, existing.id);
        continue;
      }
      try {
        const id = await scheduler.create({
          sessionId: session,
          title: "Agent Relay 待确认批次",
          everySeconds: 300,
          deadline: batch.created_at + 86400000,
          prompt: buildRecoveryPrompt(marker, batch.id),
        });
        if (db.recoveryTask(batch.id, id)) {
          wanted.add(id);
          report.created++;
        } else await scheduler.delete({ id, sessionId: session });
      } catch (error) {
        report.errors.push(String(error));
      }
    }
    for (const b of db.routes()) {
      let s = db.live(b);
      if (!s) continue;
      if (await expire(s)) continue;
      const open = db.open(b.id);
      if (s.status !== "active") {
        await cancel(s);
        continue;
      }
      if (open) {
        await cancel(s);
        continue;
      }
      // 确认落库后、恢复提醒前崩溃：没有开放批次时安全恢复原规划，不重放已处理事件。
      if (
        s.planning_state === "deciding" &&
        !db.visiblePending(b.id).length
      ) {
        subs.update({
          id: s.id,
          expected_status: s.status,
          patch: {
            planning_state: s.selected_interval_seconds ? "ready" : "pending",
            updated_at: now(),
          },
        });
        s = subs.get(s.id)!;
      }
      if (s.planning_state !== "ready") {
        if (s.planning_state === "pending" && now() - s.created_at >= 300000)
          db.append(
            b,
            {
              id: `plan:${s.id}`,
              subscription_id: s.id,
              kind: "planning",
              body: "尚未选择关注频率，请调用relay_plan并告知用户。",
            },
            now(),
          );
        await cancel(s);
        continue;
      }
      const found = tasks.find(
        (t) =>
          t.id === s.schedule_task_id &&
          t.status === "active" &&
          t.sessionId === s.dsh_session_id &&
          parseV2Marker(t.prompt) === s.id,
      );
      if (found) {
        wanted.add(found.id);
        continue;
      }
      try {
        await schedule(s);
        const fresh = subs.get(s.id)!;
        if (fresh.schedule_task_id) {
          wanted.add(fresh.schedule_task_id);
          report.created++;
        }
      } catch (error) {
        report.errors.push(String(error));
      }
    }
    for (const task of tasks) {
      if (
        !wanted.has(task.id) &&
        (parseV2Marker(task.prompt) || hasLegacyMarker(task.prompt))
      ) {
        try {
          if (
            await scheduler.delete({ id: task.id, sessionId: task.sessionId })
          )
            report.deleted++;
        } catch (error) {
          report.errors.push(String(error));
        }
      }
    }
    return report;
  }

  return { cancel, end, expire, schedule, reconcileRun };
}
