import type { UnreadHost } from "./unread.js";

export interface SessionSubscriptionItem {
  id: string;
  agent: string;
  external_session_id: string;
  external_session_title: string | null;
  dsh_session_id: string;
  status: "active" | "paused";
  topic: string | null;
  hard_expires_at: number;
  updated_at: number;
}

export interface SessionSubscriptionSnapshot {
  bySession: ReadonlyMap<string, readonly SessionSubscriptionItem[]>;
  activeSessionId: string | null;
  busySessions: ReadonlySet<string>;
  dismissedSignatures: ReadonlyMap<string, string>;
  lastError: string | null;
}

interface Rpc {
  call(
    channel: string,
    method: string,
    args: unknown,
  ): Promise<{ ok: boolean; value?: unknown; error?: { message?: string } }>;
}

export function pausedSignature(items: readonly SessionSubscriptionItem[]): string {
  return items
    .filter((item) => item.status === "paused")
    .map((item) => `${item.id}:${item.updated_at}`)
    .sort()
    .join("|");
}

function resolveActiveSessionId(
  host: Partial<Pick<UnreadHost, "sessions" | "layout">>,
): string | null {
  const list = host.sessions?.list?.getSnapshot();
  const panelInfo = host.layout?.panelInfo?.getSnapshot();
  if (
    !list ||
    list.phase !== "ready" ||
    !panelInfo ||
    panelInfo.activePanelId !== null
  ) {
    return null;
  }
  const found = Object.entries(list.byId).find(
    ([, row]) => (row.retainedBy.mainView ?? 0) > 0,
  );
  return found ? found[0] : null;
}

export function createSessionSubscriptionController(
  rpc: Rpc,
  host: Partial<Pick<UnreadHost, "sessions" | "layout" | "onVisibilityChange" | "every">>,
) {
  let snapshot: SessionSubscriptionSnapshot = {
    bySession: new Map(),
    activeSessionId: null,
    busySessions: new Set(),
    dismissedSignatures: new Map(),
    lastError: null,
  };
  const listeners = new Set<() => void>();
  let stopped = false;
  let polling = false;

  function emit(next: SessionSubscriptionSnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function groupItems(
    items: readonly SessionSubscriptionItem[],
  ): Map<string, SessionSubscriptionItem[]> {
    const map = new Map<string, SessionSubscriptionItem[]>();
    for (const item of items) {
      if (!item.dsh_session_id) continue;
      if (item.status !== "active" && item.status !== "paused") continue;
      const list = map.get(item.dsh_session_id) ?? [];
      list.push(item);
      map.set(item.dsh_session_id, list);
    }
    return map;
  }

  async function refresh() {
    if (stopped || polling) return;
    polling = true;
    try {
      const result = await rpc.call("/api", "agent-relay/session_subscriptions", {});
      if (stopped || !result.ok) return;
      const raw = (result.value as { items?: unknown })?.items;
      if (!Array.isArray(raw)) return;
      const bySession = groupItems(raw as SessionSubscriptionItem[]);
      emit({
        ...snapshot,
        bySession,
        activeSessionId: resolveActiveSessionId(host),
      });
    } catch {
      // 断线保留上次快照，重连后自动恢复。
    } finally {
      polling = false;
    }
  }

  function updateView() {
    if (stopped) return;
    const nextActive = resolveActiveSessionId(host);
    if (nextActive === snapshot.activeSessionId) return;
    emit({ ...snapshot, activeSessionId: nextActive });
  }

  async function pauseSession(
    sessionId: string,
    subscriptionIds?: string[],
  ): Promise<{ ok: boolean; error?: string }> {
    if (snapshot.busySessions.has(sessionId)) {
      return { ok: false, error: "正在处理中" };
    }
    const busy = new Set(snapshot.busySessions);
    busy.add(sessionId);
    emit({ ...snapshot, busySessions: busy, lastError: null });
    try {
      const result = await rpc.call(
        "/api",
        "agent-relay/pause_session_subscriptions",
        {
          dsh_session_id: sessionId,
          ...(subscriptionIds && subscriptionIds.length > 0
            ? { subscription_ids: subscriptionIds }
            : {}),
        },
      );
      if (!result.ok) {
        const message = result.error?.message ?? "暂停订阅失败";
        const nextBusy = new Set(snapshot.busySessions);
        nextBusy.delete(sessionId);
        emit({ ...snapshot, busySessions: nextBusy, lastError: message });
        return { ok: false, error: message };
      }
      // 刚主动暂停：清除该会话的旧关闭标记，确保聊天窗系统提示条立即显现。
      const nextDismissed = new Map(snapshot.dismissedSignatures);
      nextDismissed.delete(sessionId);
      const nextBusy = new Set(snapshot.busySessions);
      nextBusy.delete(sessionId);
      emit({
        ...snapshot,
        busySessions: nextBusy,
        dismissedSignatures: nextDismissed,
        lastError: null,
      });
      await refresh();
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "暂停订阅失败";
      const nextBusy = new Set(snapshot.busySessions);
      nextBusy.delete(sessionId);
      emit({ ...snapshot, busySessions: nextBusy, lastError: message });
      return { ok: false, error: message };
    }
  }

  async function resumeSubscription(
    sessionId: string,
    subscriptionId: string,
  ): Promise<{ ok: boolean; error?: string }> {
    if (snapshot.busySessions.has(sessionId)) {
      return { ok: false, error: "正在处理中" };
    }
    const busy = new Set(snapshot.busySessions);
    busy.add(sessionId);
    emit({ ...snapshot, busySessions: busy, lastError: null });
    try {
      const result = await rpc.call("/api", "agent-relay/resume", {
        subscription_id: subscriptionId,
      });
      const nextBusy = new Set(snapshot.busySessions);
      nextBusy.delete(sessionId);
      if (!result.ok) {
        const message = result.error?.message ?? "恢复订阅失败";
        emit({ ...snapshot, busySessions: nextBusy, lastError: message });
        return { ok: false, error: message };
      }
      emit({ ...snapshot, busySessions: nextBusy, lastError: null });
      await refresh();
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "恢复订阅失败";
      const nextBusy = new Set(snapshot.busySessions);
      nextBusy.delete(sessionId);
      emit({ ...snapshot, busySessions: nextBusy, lastError: message });
      return { ok: false, error: message };
    }
  }

  function dismissBanner(sessionId: string) {
    const items = snapshot.bySession.get(sessionId) ?? [];
    const sig = pausedSignature(items);
    if (!sig) return;
    const next = new Map(snapshot.dismissedSignatures);
    next.set(sessionId, sig);
    emit({ ...snapshot, dismissedSignatures: next });
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    pauseSession,
    resumeSubscription,
    dismissBanner,
    start() {
      stopped = false;
      const releases: Array<() => void> = [];
      if (host.sessions?.list?.subscribe) {
        releases.push(host.sessions.list.subscribe(updateView));
      }
      if (host.layout?.panelInfo?.subscribe) {
        releases.push(host.layout.panelInfo.subscribe(updateView));
      }
      if (host.onVisibilityChange) {
        releases.push(
          host.onVisibilityChange(() => {
            void refresh();
          }),
        );
      }
      if (host.every) {
        releases.push(
          host.every(() => {
            void refresh();
          }),
        );
      }
      updateView();
      void refresh();
      return () => {
        stopped = true;
        for (const release of releases) release();
      };
    },
  };
}

export type SessionSubscriptionController = ReturnType<
  typeof createSessionSubscriptionController
>;
