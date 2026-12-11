import { useEffect, useRef, useState } from "react";
import { label } from "./format.js";
import {
  canSendToTarget,
  sendDisabledReason,
  type AgentCapabilityItem,
  type BridgeEventItem,
  type PanelTarget,
  type RecoveredBatch,
  type RelayCall,
  type Snapshot,
  type SnapshotState,
  type SubscriptionView,
} from "./types.js";

export function useDetailDrawer({
  call,
  drawer,
  current,
  capabilities,
  failures,
  setBusy,
  setError,
  setNotice,
  triggerRefresh,
  closeDrawer,
}: {
  call: RelayCall;
  drawer: string;
  current: PanelTarget | undefined;
  capabilities: readonly AgentCapabilityItem[];
  failures: string;
  setBusy: (value: boolean) => void;
  setError: (value: string) => void;
  setNotice: (value: string) => void;
  triggerRefresh: () => void;
  closeDrawer: () => void;
}) {
  const [snapshot, setSnapshot] = useState<SnapshotState | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [events, setEvents] = useState<BridgeEventItem[]>([]);
  const [eventNext, setEventNext] = useState<number | null>(null);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState("");
  const [recoveredBatch, setRecoveredBatch] = useState<RecoveredBatch | null>(
    null,
  );
  const [message, setMessage] = useState("");
  // 查阅代次：关闭/切换/卸载时递增，过期响应不得更新界面。
  const inspectGen = useRef(0);
  const eventsGen = useRef(0);

  useEffect(
    () => () => {
      inspectGen.current++;
      eventsGen.current++;
    },
    [],
  );

  useEffect(() => {
    if (
      drawer === "detail" &&
      current &&
      (current.agent === "codex" ||
        current.agent === "agy" ||
        current.agent === "hermes")
    )
      void inspect(current);
  }, [drawer, current?.id]);

  useEffect(() => {
    setEvents([]);
    setEventNext(null);
    setRecoveredBatch(null);
    setEventsError("");
    if ((drawer === "detail" || drawer === "route") && current)
      void loadEvents(current, 0);
    return () => {
      eventsGen.current++;
    };
  }, [drawer, current?.id]);

  function bumpGenerations() {
    inspectGen.current++;
    eventsGen.current++;
    setInspecting(false);
  }

  function resetSnapshot() {
    inspectGen.current++;
    setSnapshot(null);
  }

  async function loadEvents(sub: PanelTarget, after: number) {
    const gen = ++eventsGen.current;
    setEventsLoading(true);
    setEventsError("");
    try {
      const value = await call<{
        items: BridgeEventItem[];
        next_sequence: number | null;
      }>("events", {
        ...(sub.kind === "route"
          ? {
              ...(sub.device_id && sub.device_id !== "local"
                ? { device_id: sub.device_id }
                : {}),
              agent: sub.agent,
              external_session_id: sub.external_session_id,
            }
          : { subscription_id: sub.id }),
        after_sequence: after,
        limit: 20,
      });
      if (gen === eventsGen.current) {
        setEvents((previous) =>
          after ? [...previous, ...value.items] : value.items,
        );
        setEventNext(value.next_sequence);
      }
    } catch (e) {
      if (gen === eventsGen.current) setEventsError((e as Error).message);
    } finally {
      if (gen === eventsGen.current) setEventsLoading(false);
    }
  }

  async function readBatch(id: string) {
    const gen = ++eventsGen.current;
    setEventsLoading(true);
    setEventsError("");
    try {
      const value = await call<RecoveredBatch>("batch", { batch_id: id });
      if (gen === eventsGen.current) setRecoveredBatch(value);
    } catch (e) {
      if (gen === eventsGen.current) setEventsError((e as Error).message);
    } finally {
      if (gen === eventsGen.current) setEventsLoading(false);
    }
  }

  async function inspect(sub: Pick<PanelTarget, "agent" | "external_session_id" | "device_id">) {
    const gen = ++inspectGen.current;
    const t = {
      device_id: sub.device_id,
      agent: sub.agent,
      external_session_id: sub.external_session_id,
    };
    setInspecting(true);
    setError("");
    setSnapshot(null);
    try {
      const value = await call<Snapshot>("inspect", {
        ...(t.device_id && t.device_id !== "local" ? { device_id: t.device_id } : {}),
        agent: t.agent,
        external_session_id: t.external_session_id,
      });
      if (gen === inspectGen.current) {
        setSnapshot({
          device_id: t.device_id,
          agent: t.agent,
          external_session_id: t.external_session_id,
          value,
        });
        triggerRefresh();
      }
    } catch (e) {
      if (gen === inspectGen.current) setError((e as Error).message);
    } finally {
      if (gen === inspectGen.current) setInspecting(false);
    }
  }

  async function saveConfig(sub: SubscriptionView) {
    setBusy(true);
    setError("");
    try {
      await call("update", {
        subscription_id: sub.id,
        max_consecutive_failures: Number(failures),
      });
      setNotice("订阅配置已保存。");
      triggerRefresh();
      closeDrawer();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function send(sub: SubscriptionView) {
    setBusy(true);
    setError("");
    try {
      const value = await call<{
        message: { status: string; error?: string | null };
      }>("send", {
        ...(sub.device_id && sub.device_id !== "local"
          ? { device_id: sub.device_id }
          : {}),
        agent: sub.agent,
        external_session_id: sub.external_session_id,
        subscription_id: sub.id,
        content: message,
      });
      setNotice(
        `消息${label(value.message.status)}${value.message.error ? `：${value.message.error}` : value.message.status === "queued" ? "；会话空闲后推送，Claude 确认后显示已确认。" : "；已发送不代表任务完成。"}`,
      );
      triggerRefresh();
      closeDrawer();
      setMessage("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return {
    snapshot,
    inspecting,
    events,
    eventNext,
    eventsLoading,
    eventsError,
    recoveredBatch,
    message,
    setMessage,
    bumpGenerations,
    resetSnapshot,
    loadEvents,
    readBatch,
    inspect,
    saveConfig,
    send,
    sendAllowed: (sub: Pick<PanelTarget, "agent" | "external_session_id">) =>
      canSendToTarget(capabilities, snapshot, sub),
    sendReason: (sub: Pick<PanelTarget, "agent" | "external_session_id">) =>
      sendDisabledReason(snapshot, sub),
  };
}
