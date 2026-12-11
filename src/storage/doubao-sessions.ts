import type { DatabaseSync } from "node:sqlite";
import { integer, text } from "./records.js";

export type DoubaoTurnStatus = "running" | "completed" | "failed" | "unknown";

export interface DoubaoSessionRecord {
  conversation_id: string;
  title: string | null;
  last_section_id: string | null;
  last_message_index: number | null;
  created_at: number;
  updated_at: number;
}

export interface DoubaoTurnRecord {
  message_id: string;
  conversation_id: string;
  question_id: string | null;
  reply_message_id: string | null;
  section_id: string | null;
  deep_think: boolean;
  status: DoubaoTurnStatus;
  reply: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface DoubaoSessionStore {
  getSession(conversationId: string): DoubaoSessionRecord | null;
  listSessions(limit?: number): DoubaoSessionRecord[];
  upsertSession(input: {
    conversation_id: string;
    title?: string | null;
    last_section_id?: string | null;
    last_message_index?: number | null;
    now: number;
  }): DoubaoSessionRecord;
  updateSessionAnchor(input: {
    conversation_id: string;
    last_section_id?: string | null;
    last_message_index?: number | null;
    now: number;
  }): void;
  getTurn(messageId: string): DoubaoTurnRecord | null;
  latestTurn(conversationId: string): DoubaoTurnRecord | null;
  upsertTurn(input: {
    message_id: string;
    conversation_id: string;
    question_id?: string | null;
    reply_message_id?: string | null;
    section_id?: string | null;
    deep_think?: boolean;
    status: DoubaoTurnStatus;
    reply?: string | null;
    error?: string | null;
    now: number;
  }): DoubaoTurnRecord;
  finishTurn(input: {
    message_id: string;
    status: Exclude<DoubaoTurnStatus, "running">;
    reply?: string | null;
    error?: string | null;
    question_id?: string | null;
    reply_message_id?: string | null;
    section_id?: string | null;
    now: number;
  }): void;
}

function sessionFromRow(row: Record<string, unknown> | undefined): DoubaoSessionRecord | null {
  if (!row) return null;
  return {
    conversation_id: String(row.conversation_id),
    title: typeof row.title === "string" ? row.title : null,
    last_section_id: typeof row.last_section_id === "string" ? row.last_section_id : null,
    last_message_index: typeof row.last_message_index === "number" ? row.last_message_index : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function turnFromRow(row: Record<string, unknown> | undefined): DoubaoTurnRecord | null {
  if (!row) return null;
  return {
    message_id: String(row.message_id),
    conversation_id: String(row.conversation_id),
    question_id: typeof row.question_id === "string" ? row.question_id : null,
    reply_message_id: typeof row.reply_message_id === "string" ? row.reply_message_id : null,
    section_id: typeof row.section_id === "string" ? row.section_id : null,
    deep_think: Number(row.deep_think) === 1,
    status: row.status as DoubaoTurnStatus,
    reply: typeof row.reply === "string" ? row.reply : null,
    error: typeof row.error === "string" ? row.error : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

// 仅保存并管理由本插件创建的豆包会话及各轮次回复，不接管未登记的外部豆包会话。
export function createDoubaoSessions(db: DatabaseSync): DoubaoSessionStore {
  return {
    getSession(conversationId) {
      text(conversationId, "conversation_id");
      return sessionFromRow(
        db
          .prepare("SELECT * FROM relay_doubao_session WHERE conversation_id=?")
          .get(conversationId) as Record<string, unknown> | undefined,
      );
    },
    listSessions(limit = 50) {
      integer(limit, "limit", 1);
      if (limit > 1000) throw new TypeError("limit 不能超过 1000");
      const rows = db
        .prepare(
          "SELECT * FROM relay_doubao_session ORDER BY updated_at DESC, conversation_id DESC LIMIT ?",
        )
        .all(limit) as Record<string, unknown>[];
      return rows.map((row) => sessionFromRow(row)!);
    },
    upsertSession({ conversation_id, title = null, last_section_id = null, last_message_index = null, now }) {
      text(conversation_id, "conversation_id");
      integer(now, "now");
      db.prepare(
        `INSERT INTO relay_doubao_session(conversation_id,title,last_section_id,last_message_index,created_at,updated_at)
         VALUES(?,?,?,?,?,?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           title=COALESCE(excluded.title, relay_doubao_session.title),
           last_section_id=COALESCE(excluded.last_section_id, relay_doubao_session.last_section_id),
           last_message_index=COALESCE(excluded.last_message_index, relay_doubao_session.last_message_index),
           updated_at=excluded.updated_at`,
      ).run(
        conversation_id,
        title,
        last_section_id,
        last_message_index,
        now,
        now,
      );
      return this.getSession(conversation_id)!;
    },
    updateSessionAnchor({ conversation_id, last_section_id = null, last_message_index = null, now }) {
      text(conversation_id, "conversation_id");
      integer(now, "now");
      db.prepare(
        `UPDATE relay_doubao_session
         SET last_section_id=COALESCE(?, last_section_id),
             last_message_index=COALESCE(?, last_message_index),
             updated_at=?
         WHERE conversation_id=?`,
      ).run(last_section_id, last_message_index, now, conversation_id);
    },
    getTurn(messageId) {
      text(messageId, "message_id");
      return turnFromRow(
        db
          .prepare("SELECT * FROM relay_doubao_turn WHERE message_id=?")
          .get(messageId) as Record<string, unknown> | undefined,
      );
    },
    latestTurn(conversationId) {
      text(conversationId, "conversation_id");
      return turnFromRow(
        db
          .prepare(
            "SELECT * FROM relay_doubao_turn WHERE conversation_id=? ORDER BY created_at DESC, message_id DESC LIMIT 1",
          )
          .get(conversationId) as Record<string, unknown> | undefined,
      );
    },
    upsertTurn({
      message_id,
      conversation_id,
      question_id = null,
      reply_message_id = null,
      section_id = null,
      deep_think = false,
      status,
      reply = null,
      error = null,
      now,
    }) {
      text(message_id, "message_id");
      text(conversation_id, "conversation_id");
      integer(now, "now");
      db.prepare(
        `INSERT INTO relay_doubao_turn(message_id,conversation_id,question_id,reply_message_id,section_id,deep_think,status,reply,error,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(message_id) DO UPDATE SET
           question_id=COALESCE(excluded.question_id, relay_doubao_turn.question_id),
           reply_message_id=COALESCE(excluded.reply_message_id, relay_doubao_turn.reply_message_id),
           section_id=COALESCE(excluded.section_id, relay_doubao_turn.section_id),
           deep_think=excluded.deep_think,
           status=excluded.status,
           reply=excluded.reply,
           error=excluded.error,
           updated_at=excluded.updated_at`,
      ).run(
        message_id,
        conversation_id,
        question_id,
        reply_message_id,
        section_id,
        deep_think ? 1 : 0,
        status,
        reply,
        error,
        now,
        now,
      );
      return this.getTurn(message_id)!;
    },
    finishTurn({
      message_id,
      status,
      reply = null,
      error = null,
      question_id = null,
      reply_message_id = null,
      section_id = null,
      now,
    }) {
      text(message_id, "message_id");
      integer(now, "now");
      db.prepare(
        `UPDATE relay_doubao_turn
         SET status=?,
             reply=?,
             error=?,
             question_id=COALESCE(?, question_id),
             reply_message_id=COALESCE(?, reply_message_id),
             section_id=COALESCE(?, section_id),
             updated_at=?
         WHERE message_id=?`,
      ).run(
        status,
        reply,
        error,
        question_id,
        reply_message_id,
        section_id,
        now,
        message_id,
      );
    },
  };
}
