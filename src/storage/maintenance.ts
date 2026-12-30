import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { integer, text } from "./records.js";
import { planRelayCleanup, type StaleExpiredSummary } from "./relay-retention.js";
import type { BackgroundJob } from "../background-jobs.js";

export interface HistoryCleanup {
  now: number;
  retention_days?: number;
  onExpiredJobs?: (jobs: BackgroundJob[]) => void;
  onStaleExpired?: (summary: StaleExpiredSummary) => void;
}

// 仅在确认旧执行实例退出后的启动阶段调用，不在普通连接打开时隐式恢复。
export function recoverInterrupted(db: DatabaseSync, { now }: { now: number }) {
  integer(now, "now");
  return transaction(db, () => {
    const messages_unknown = db
      .prepare(
        "UPDATE relay_message SET status='unknown',error='上次执行中断，发送结果未知' WHERE status='sending'",
      )
      .run().changes;
    const notifications_unknown = db
      .prepare(
        "UPDATE relay_notification SET delivery_status='unknown',delivery_error='上次执行中断，投递结果未知',next_attempt_at=NULL WHERE delivery_status='delivering'",
      )
      .run().changes;
    db.prepare(
      "UPDATE relay_doubao_turn SET status='unknown',error='上次执行中断，豆包回复结果未知',updated_at=? WHERE status='running'",
    ).run(now);
    return { messages_unknown, notifications_unknown };
  });
}
export function cleanupHistory(
  db: DatabaseSync,
  { now, retention_days = 30, onExpiredJobs, onStaleExpired }: HistoryCleanup,
  jobs: BackgroundJob[],
) {
  integer(now, "now");
  integer(retention_days, "retention_days", 1);
  const duration = retention_days * 86400000;
  if (!Number.isSafeInteger(duration)) throw new TypeError("保留期过大");
  const cutoff = now - duration;
  const { expiredJobs, staleExpired, ...result } = transaction(db, () => {
    const plan = planRelayCleanup(cutoff, jobs, db);
    const removeMessage = db.prepare("DELETE FROM relay_message WHERE id=?");
    for (const id of plan.expiredMessages) removeMessage.run(id);
    const messages_deleted = plan.expiredMessages.length;
    const notifications_deleted = db
      .prepare("DELETE FROM relay_notification WHERE created_at<=?")
      .run(cutoff).changes;
    // 清理超期且已终态的会话桥梁事件与批次（仅删超过保留期的已处理/终态记录，保留期内维持 push 幂等键）。
    db.prepare(
      `DELETE FROM relay_bridge_event WHERE created_at<=? AND (
        processed_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM relay_bridge_batch b
          WHERE b.id=relay_bridge_event.batch_id AND b.state IN ('processed','needs_attention','unknown_attention')
        )
      )`,
    ).run(cutoff);
    db.prepare(
      `DELETE FROM relay_bridge_batch WHERE created_at<=?
        AND state IN ('processed','needs_attention','unknown_attention')
        AND NOT EXISTS (SELECT 1 FROM relay_bridge_event e WHERE e.batch_id=relay_bridge_batch.id)`,
    ).run(cutoff);
    // 清理已终态定向通知与已结束 TeamRelay 运行（子表通过 ON DELETE CASCADE 级联清理）。
    const removeNotice = db.prepare("DELETE FROM relay_targeted_notification WHERE request_id=?");
    for (const id of plan.expiredNotices) removeNotice.run(id);
    db.prepare(
      "DELETE FROM relay_team_run WHERE updated_at<=? AND status IN ('succeeded','failed','cancelled','partially_completed')",
    ).run(cutoff);
    // 清理超期且已终态的豆包轮次记录；保留会话登记行以便持续多轮续聊。
    db.prepare(
      "DELETE FROM relay_doubao_turn WHERE updated_at<=? AND status IN ('completed','failed','unknown')",
    ).run(cutoff);
    // 清理严格早于已读水位的历史未读回执，保留当前已读水位行本身。
    db.prepare(
      `DELETE FROM relay_receipt WHERE EXISTS (
        SELECT 1 FROM relay_read_cursor c
        WHERE c.dsh_session_id=relay_receipt.dsh_session_id AND relay_receipt.sequence<c.sequence
      )`,
    ).run();
    return {
      messages_deleted,
      notifications_deleted,
      expiredJobs: plan.expiredJobs,
      staleExpired: plan.staleExpired,
    };
  });
  // 文件清理只在数据库事务提交成功后进行。
  onExpiredJobs?.(expiredJobs);
  if (staleExpired.jobs > 0 || staleExpired.messages > 0 || staleExpired.notices > 0) {
    onStaleExpired?.(staleExpired);
  }
  return result;
}
// 订阅只拥有普通消息。保留历史接力的原始投递事实，并解除对旧订阅的引用。
function detachRelayMessages(db: DatabaseSync, where: string, ...params: (number | string)[]) {
  db.prepare(`UPDATE relay_message SET subscription_id=NULL
    WHERE (request_id IS NOT NULL OR trace_id IS NOT NULL OR id LIKE 'external:%')
    AND ${where}`).run(...params);
}

export function deleteSubscription(
  db: DatabaseSync,
  { id }: { id: string },
) {
  text(id, "id");
  return transaction(db, () => {
    detachRelayMessages(db, "subscription_id=?", id);
    db.prepare(
      `UPDATE relay_bridge_batch
       SET state=CASE WHEN state IN ('delivering','unknown') THEN 'unknown_attention' ELSE 'needs_attention' END,
           retry_at=NULL, error='所属订阅已删除，批次已收敛'
       WHERE subscription_id=? AND state IN ('pending','delivering','unknown','delivered','exhausted','muted')`,
    ).run(id);
    return {
      notifications: db
        .prepare("DELETE FROM relay_notification WHERE subscription_id=?")
        .run(id).changes,
      messages: db
        .prepare("DELETE FROM relay_message WHERE subscription_id=?")
        .run(id).changes,
      subscriptions: db
        .prepare("DELETE FROM relay_subscription WHERE id=?")
        .run(id).changes,
    };
  });
}
// 批量删除创建超过 retention_days 天且已结束或已达硬截止的订阅及其关联通知与消息；同步收敛孤儿桥梁批次；不删除 DSH 接收会话。
export function cleanupSubscriptions(
  db: DatabaseSync,
  { now, retention_days = 7 }: { now: number; retention_days?: number },
) {
  integer(now, "now");
  integer(retention_days, "retention_days", 1);
  const duration = retention_days * 86400000;
  if (!Number.isSafeInteger(duration)) throw new TypeError("保留期过大");
  const cutoff = now - duration;
  const expiredSubQuery =
    "SELECT id FROM relay_subscription WHERE created_at<=? AND (status='ended' OR hard_expires_at<=?)";
  return transaction(db, () => {
    detachRelayMessages(db, `subscription_id IN (${expiredSubQuery})`, cutoff, now);
    db.prepare(
      `UPDATE relay_bridge_batch
       SET state=CASE WHEN state IN ('delivering','unknown') THEN 'unknown_attention' ELSE 'needs_attention' END,
           retry_at=NULL, error='所属订阅已清理，批次已收敛'
       WHERE subscription_id IN (${expiredSubQuery})
         AND state IN ('pending','delivering','unknown','delivered','exhausted','muted')`,
    ).run(cutoff, now);
    return {
      notifications: db
        .prepare(
          `DELETE FROM relay_notification WHERE subscription_id IN (${expiredSubQuery})`,
        )
        .run(cutoff, now).changes,
      messages: db
        .prepare(
          `DELETE FROM relay_message WHERE subscription_id IN (${expiredSubQuery})`,
        )
        .run(cutoff, now).changes,
      subscriptions: db
        .prepare(
          "DELETE FROM relay_subscription WHERE created_at<=? AND (status='ended' OR hard_expires_at<=?)",
        )
        .run(cutoff, now).changes,
    };
  });
}
