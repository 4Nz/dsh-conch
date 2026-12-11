import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  LOCAL_DEVICE_ID,
  type Message,
  type MessageInput,
  type MessageFilter,
  type TransitionInput,
} from "./types.js";
import { text, validate, decode, insert, list, fields } from "./records.js";
export function createMessages(db: DatabaseSync) {
  const table = "relay_message",
    allowed = fields(db, table);
  const get = (id: string) => {
    text(id, "id");
    return decode<Message>(
      db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id),
    );
  };
  return {
    get,
    list: (options: MessageFilter = {}) =>
      list<Message>(db, table, options, [
        "device_id",
        "agent",
        "external_session_id",
        "subscription_id",
      ]),
    create(input: MessageInput) {
      if ("status" in input && input.status !== "sending" && input.status !== "queued")
        throw new TypeError("新消息必须 sending 或 queued");
      text(input.content, "content");
      insert(db, table, { device_id: LOCAL_DEVICE_ID, status: "sending", ...input }, allowed);
      return get(input.id)!;
    },
    // 只能从 sending 或 queued 结算一次；返回 false 表示状态已被其他路径改变。
    transition({
      id,
      expected_status,
      status,
      external_session_id,
      error = null,
      external_ref = null,
      sent_at = null,
    }: TransitionInput) {
      text(id, "id");
      text(expected_status, "expected_status");
      if (external_session_id !== undefined) text(external_session_id, "external_session_id");
      if (!["sent", "rejected", "failed", "unknown"].includes(status))
        throw new TypeError("目标状态无效");
      validate({ sent_at });
      if (expected_status !== "sending" && expected_status !== "queued") return false;
      return (
        db
          .prepare(
            `UPDATE ${table} SET external_session_id=COALESCE(?,external_session_id),status=?,error=?,external_ref=?,sent_at=? WHERE id=? AND status=?`,
          )
          .run(external_session_id ?? null, status, error, external_ref, sent_at, id, expected_status).changes === 1
      );
    },
    // Adapter 交给 channel 排队：sending → queued，等会话空闲后由 channel 服务推送。
    enqueue(id: string) {
      text(id, "id");
      return (
        db.prepare(`UPDATE ${table} SET status='queued',error=NULL WHERE id=? AND status='sending'`).run(id).changes === 1
      );
    },
    // 记录 Claude 的 ack。仅对已推送（sent）且未 ack 的消息生效；
    // ack 超时已记为 unknown 的 channel 消息收到迟到的 ack 时改回 sent。
    ack({ id, acked_at, summary = null }: { id: string; acked_at: number; summary?: string | null }) {
      text(id, "id");
      validate({ acked_at });
      return (
        db
          .prepare(
            `UPDATE ${table} SET status='sent',sent_at=COALESCE(sent_at,?),error=NULL,acked_at=?,ack_summary=? WHERE id=? AND acked_at IS NULL AND external_ref LIKE 'channel:%' AND status IN ('sent','unknown')`,
          )
          .run(acked_at, acked_at, summary, id).changes === 1
      );
    },
    // 推送后超时未收到 ack：结果不明，记为 unknown，不重发。
    ackTimeout(id: string, error: string) {
      text(id, "id");
      return (
        db
          .prepare(
            `UPDATE ${table} SET status='unknown',sent_at=NULL,error=? WHERE id=? AND status='sent' AND acked_at IS NULL AND external_ref LIKE 'channel:%'`,
          )
          .run(error, id).changes === 1
      );
    },
    // 按创建顺序列出本机某会话的待投递消息（仅限 local，防止本机 channel 队列误投远端消息）。
    queued(agent: string, external_session_id: string, deviceId = LOCAL_DEVICE_ID) {
      text(external_session_id, "external_session_id");
      return db
        .prepare(
          `SELECT * FROM ${table} WHERE status='queued' AND device_id=? AND agent=? AND external_session_id=? ORDER BY created_at,id`,
        )
        .all(deviceId, agent, external_session_id)
        .map((row) => decode<Message>(row)!);
    },
    // 列出本机某 Agent 当前存在待投递消息的外部会话 ID，避免无队列时轮询外部进程状态。
    queuedSessions(agent: string, deviceId = LOCAL_DEVICE_ID) {
      return db
        .prepare(
          `SELECT DISTINCT external_session_id FROM ${table} WHERE status='queued' AND device_id=? AND agent=?`,
        )
        .all(deviceId, agent)
        .map((row) => String((row as { external_session_id: string }).external_session_id));
    },
    // 本机某会话已推送、未 ack 且未超时的 channel 消息；存在时不推送下一条。
    inFlight(agent: string, external_session_id: string, deviceId = LOCAL_DEVICE_ID) {
      text(external_session_id, "external_session_id");
      return db
        .prepare(
          `SELECT * FROM ${table} WHERE status='sent' AND acked_at IS NULL AND external_ref LIKE 'channel:%' AND device_id=? AND agent=? AND external_session_id=? ORDER BY sent_at`,
        )
        .all(deviceId, agent, external_session_id)
        .map((row) => decode<Message>(row)!);
    },
    // 本机入队早于 before 仍未推送的消息，用于等待超时判定。
    queuedBefore(before: number, deviceId = LOCAL_DEVICE_ID) {
      validate({ created_at: before });
      return db
        .prepare(`SELECT * FROM ${table} WHERE status='queued' AND device_id=? AND created_at<=? ORDER BY created_at,id`)
        .all(deviceId, before)
        .map((row) => decode<Message>(row)!);
    },
    // 本机已推送但尚未 ack 的消息，用于 ack 超时判定。
    awaitingAck(before: number, deviceId = LOCAL_DEVICE_ID) {
      validate({ sent_at: before });
      return db
        .prepare(
          `SELECT * FROM ${table} WHERE status='sent' AND acked_at IS NULL AND external_ref LIKE 'channel:%' AND device_id=? AND sent_at<=? ORDER BY sent_at`,
        )
        .all(deviceId, before)
        .map((row) => decode<Message>(row)!);
    },
  };
}
