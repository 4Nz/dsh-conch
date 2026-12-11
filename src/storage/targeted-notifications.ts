import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { LOCAL_DEVICE_ID, type Agent, type Result } from "./types.js";

export interface TargetedNotification {
  device_id: string;
  request_id: string;
  agent: Agent;
  external_session_id: string;
  dsh_session_id: string;
  summary: string;
  result: Result;
  external_ref: string | null;
  delivery_key: string;
  state: "pending" | "delivering" | "delivered" | "unknown" | "failed";
  attempts: number;
  retry_at: number | null;
  error: string | null;
  created_at: number;
}
export function createTargetedNotificationStore(db: DatabaseSync) {
  return {
    get(requestId: string, deviceId = LOCAL_DEVICE_ID): TargetedNotification | null {
      return db.prepare("SELECT * FROM relay_targeted_notification WHERE device_id=? AND request_id=?").get(deviceId, requestId) as unknown as TargetedNotification ?? null;
    },
    insert(input: Pick<TargetedNotification, "request_id" | "agent" | "external_session_id" | "dsh_session_id" | "summary" | "result" | "external_ref"> & { device_id?: string }, now: number) {
      const deviceId = input.device_id ?? LOCAL_DEVICE_ID;
      const keyPrefix = deviceId === LOCAL_DEVICE_ID ? "relay-target" : `remote:${deviceId}:relay-target`;
      db.prepare(`INSERT INTO relay_targeted_notification
        (device_id,request_id,agent,external_session_id,dsh_session_id,summary,result,external_ref,delivery_key,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(deviceId, input.request_id, input.agent, input.external_session_id, input.dsh_session_id,
          input.summary, input.result, input.external_ref, `${keyPrefix}:${randomUUID()}`, now);
    },
    pending(now: number): TargetedNotification[] {
      return db.prepare(`SELECT * FROM relay_targeted_notification WHERE state='unknown'
        OR (state='pending' AND (retry_at IS NULL OR retry_at<=?)) ORDER BY created_at,request_id`).all(now) as unknown as TargetedNotification[];
    },
    claim(id: string, deviceId = LOCAL_DEVICE_ID) {
      return db.prepare("UPDATE relay_targeted_notification SET state='delivering',attempts=attempts+1 WHERE device_id=? AND request_id=? AND state='pending'").run(deviceId, id).changes > 0;
    },
    finish(id: string, state: TargetedNotification["state"], retryAt: number | null, error: string | null = null, deviceId = LOCAL_DEVICE_ID) {
      db.prepare("UPDATE relay_targeted_notification SET state=?,retry_at=?,error=? WHERE device_id=? AND request_id=?").run(state, retryAt, error, deviceId, id);
    },
    recover() {
      db.prepare("UPDATE relay_targeted_notification SET state='unknown',retry_at=NULL WHERE state='delivering'").run();
    },
  };
}
