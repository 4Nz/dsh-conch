import { createTargetedNotificationStore, type TargetedNotification } from "./targeted-notifications.js";
import { createBridgeStore } from "./bridge.js";
import { createUnreadStore } from "./unread.js";
import { createCodexSessions } from "./codex-sessions.js";
import { createDoubaoSessions } from "./doubao-sessions.js";
import { openDatabase } from "./database.js";
import { readBackgroundJobs } from "../background-jobs.js";
import type { HistoryCleanup } from "./maintenance.js";
import { createSubscriptions } from "./subscriptions.js";
import { createMessages } from "./messages.js";
import { createNotifications } from "./notifications.js";
import { createTeamRelayStore } from "./team-relay.js";
import { recoverInterrupted, cleanupHistory, deleteSubscription, cleanupSubscriptions } from "./maintenance.js";
import { decode } from "./records.js";
import type { Message, Subscription } from "./types.js";

export interface RelayHistorySnapshot {
  subscriptions: Pick<
    Subscription,
    "id" | "agent" | "external_session_id" | "dsh_session_id" | "external_session_title" | "external_cwd"
  >[];
  messages: Message[];
  resultNotices: Map<string, TargetedNotification>;
}

export function openRelayStore({ dataDir }: { dataDir: string }) {
  const db = openDatabase({ dataDir });
  return {
    subscriptions: createSubscriptions(db),
    bridge: createBridgeStore(db),
    targetedNotifications: createTargetedNotificationStore(db),
    unread: createUnreadStore(db),
    codexSessions: createCodexSessions(db),
    doubaoSessions: createDoubaoSessions(db),
    messages: createMessages(db),
    notifications: createNotifications(db),
    teamRelay: createTeamRelayStore(db),
    relaySnapshot(): RelayHistorySnapshot {
      const subscriptions = db
        .prepare(
          "SELECT id,agent,external_session_id,dsh_session_id,external_session_title,external_cwd FROM relay_subscription",
        )
        .all() as unknown as RelayHistorySnapshot["subscriptions"];
      const messages = db
        .prepare("SELECT * FROM relay_message ORDER BY created_at DESC,id DESC")
        .all()
        .map((row) => decode<Message>(row)!);
      const resultNotices = new Map<string, TargetedNotification>();
      const notices = db
        .prepare("SELECT * FROM relay_targeted_notification WHERE request_id LIKE '%:result'")
        .all() as unknown as TargetedNotification[];
      for (const notice of notices) {
        resultNotices.set(notice.request_id, notice);
      }
      return { subscriptions, messages, resultNotices };
    },
    recoverInterrupted: (options: { now: number }) =>
      recoverInterrupted(db, options),
    cleanupHistory: (options: HistoryCleanup) =>
      cleanupHistory(db, options, readBackgroundJobs(dataDir, true)),
    deleteSubscription: (options: { id: string }) => deleteSubscription(db, options),
    cleanupSubscriptions: (options: { now: number; retention_days?: number }) =>
      cleanupSubscriptions(db, options),
    close() {
      if (db.isOpen) db.close();
    },
  };
}

export type RelayStore = ReturnType<typeof openRelayStore>;
export type * from "./types.js";
export type * from "./team-relay.js";
export type * from "./doubao-sessions.js";
