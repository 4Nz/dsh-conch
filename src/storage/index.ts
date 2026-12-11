import { createTargetedNotificationStore } from "./targeted-notifications.js";
import { createBridgeStore } from "./bridge.js";
import { createUnreadStore } from "./unread.js";
import { createCodexSessions } from "./codex-sessions.js";
import { createDoubaoSessions } from "./doubao-sessions.js";
import { openDatabase } from "./database.js";
import { createSubscriptions } from "./subscriptions.js";
import { createMessages } from "./messages.js";
import { createNotifications } from "./notifications.js";
import { createTeamRelayStore } from "./team-relay.js";
import { createRemoteStore } from "./remote.js";
import { recoverInterrupted, cleanupHistory, deleteSubscription, cleanupSubscriptions } from "./maintenance.js";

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
    remote: createRemoteStore(db),
    recoverInterrupted: (options: { now: number }) =>
      recoverInterrupted(db, options),
    cleanupHistory: (options: { now: number; retention_days?: number }) =>
      cleanupHistory(db, options),
    deleteSubscription: (options: { id: string }) => deleteSubscription(db, options),
    cleanupSubscriptions: (options: { now: number; retention_days?: number }) =>
      cleanupSubscriptions(db, options),
    close() {
      if (db.isOpen) db.close();
    },
  };
}

export type RelayStore = ReturnType<typeof openRelayStore>;
export { LOCAL_DEVICE_ID } from "./types.js";
export type * from "./types.js";
export type * from "./team-relay.js";
export type * from "./doubao-sessions.js";
export type * from "./remote.js";
