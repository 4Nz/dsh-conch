import { useEffect, useState } from "react";
import type {
  ConflictState,
  DshSessionOption,
  PageCursor,
  RelayCall,
  RouteView,
  SessionInfo,
  SubscribePayload,
  SubscriptionView,
} from "./types.js";

export function useCreateDrawer({
  call,
  creating,
  cursor,
  setCursor,
  setCursorStack,
  setDrawer,
  setBusy,
  setError,
  setNotice,
  triggerRefresh,
  closeDrawer,
  openReceiver,
}: {
  call: RelayCall;
  creating: boolean;
  cursor: PageCursor | null;
  setCursor: (value: PageCursor | null) => void;
  setCursorStack: (value: (PageCursor | null)[]) => void;
  setDrawer: (value: string) => void;
  setBusy: (value: boolean) => void;
  setError: (value: string) => void;
  setNotice: (value: string) => void;
  triggerRefresh: () => void;
  closeDrawer: () => void;
  openReceiver: (id: string) => Promise<void>;
}) {
  const [deviceId, setDeviceId] = useState("local");
  const [agent, setAgent] = useState("claude");
  const [external, setExternal] = useState("");
  const [target, setTarget] = useState("");
  const [topic, setTopic] = useState("");
  const [failures, setFailures] = useState("3");
  const [candidates, setCandidates] = useState<SessionInfo[]>([]);
  const [targets, setTargets] = useState<DshSessionOption[]>([]);
  const [candidateLoading, setCandidateLoading] = useState(false);
  const [candidateError, setCandidateError] = useState("");
  const [candidateRevision, setCandidateRevision] = useState(0);
  const [conflict, setConflict] = useState<ConflictState | null>(null);

  useEffect(() => {
    if (!creating) return;
    let live = true;
    setCandidateLoading(true);
    setCandidateError("");
    setCandidates([]);
    setTargets([]);
    setExternal("");
    void Promise.allSettled([
      call<SessionInfo[]>("sessions", {
        ...(deviceId !== "local" ? { device_id: deviceId } : {}),
        agent,
        limit: 100,
      }),
      call<DshSessionOption[]>("dsh_sessions"),
    ])
      .then(([sessions, dsh]) => {
        if (!live) return;
        if (sessions.status === "fulfilled") setCandidates(sessions.value);
        if (dsh.status === "fulfilled") setTargets(dsh.value);
        setCandidateError(
          [sessions, dsh]
            .filter((r) => r.status === "rejected")
            .map(
              (r) =>
                (r as PromiseRejectedResult).reason?.message ?? "读取会话失败",
            )
            .join("；"),
        );
      })
      .catch((e) => {
        if (live) setCandidateError((e as Error).message);
      })
      .finally(() => {
        if (live) setCandidateLoading(false);
      });
    return () => {
      live = false;
    };
  }, [creating, deviceId, agent, candidateRevision]);

  function openCreate() {
    setDeviceId("local");
    setTopic("");
    setFailures("3");
    setTarget("");
    setError("");
    setDrawer("create");
  }

  async function createSubscription(payload: SubscribePayload) {
    {
      const existing = await call<{
        route: RouteView | null;
        subscription: SubscriptionView | null;
      }>("current", {
        ...(payload.device_id && payload.device_id !== "local"
          ? { device_id: payload.device_id }
          : {}),
        agent: payload.agent,
        external_session_id: payload.external_session_id,
      });
      const normalized = payload.topic?.trim() || "定期汇报新的进展或回复";
      if (
        existing.subscription &&
        (existing.subscription.topic !== normalized ||
          (payload.dsh_session_id &&
            payload.dsh_session_id !== existing.route?.dsh_session_id))
      ) {
        setConflict({ current: existing.subscription, payload });
        return;
      }
    }
    try {
      const value = await call<{
        subscription: SubscriptionView;
        schedule_ready: boolean;
      }>("subscribe", payload);
      if (value.subscription?.status === "paused") {
        setConflict({ current: value.subscription, payload, paused: true });
        setNotice(
          "原关注仍已暂停，定时检查尚未恢复；请选择继续关注或保持暂停。",
        );
        triggerRefresh();
        return;
      }
      setDrawer("");
      setConflict(null);
      setNotice(
        value.subscription?.planning_state === "pending"
          ? "关注已保存，等待 DSH 按主题规划频率；最长 24 小时。"
          : value.schedule_ready
            ? "关注已保存，宿主提醒已就绪。"
            : "关注已保存，等待 DSH 判断或宿主提醒对账。",
      );
      if (cursor) {
        setCursorStack([]);
        setCursor(null);
      } else triggerRefresh();
    } catch (e) {
      if ((e as { code?: string }).code !== "conflict") throw e;
      const existing = await call<{
        route: RouteView | null;
        subscription: SubscriptionView | null;
      }>("current", {
        ...(payload.device_id && payload.device_id !== "local"
          ? { device_id: payload.device_id }
          : {}),
        agent: payload.agent,
        external_session_id: payload.external_session_id,
      });
      if (!existing.subscription) throw e;
      setConflict({ current: existing.subscription, payload });
    }
  }

  async function continueConflict() {
    if (!conflict) return;
    setBusy(true);
    setError("");
    try {
      const sub = conflict.current;
      if (sub.status === "paused")
        await call("resume", { subscription_id: sub.id });
      else if (sub.muted)
        await call("mute", {
          ...(sub.device_id && sub.device_id !== "local"
            ? { device_id: sub.device_id }
            : {}),
          agent: sub.agent,
          external_session_id: sub.external_session_id,
          muted: false,
        });
      setNotice("已继续原关注；保留原主题、接收会话与截止时间。");
      triggerRefresh();
      closeDrawer();
      if (sub.dsh_session_id) await openReceiver(sub.dsh_session_id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function restartConflict() {
    if (!conflict) return;
    setBusy(true);
    setError("");
    try {
      await call("stop", { subscription_id: conflict.current.id });
      await createSubscription(conflict.payload);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function resubscribe(sub: SubscriptionView) {
    setBusy(true);
    setError("");
    try {
      await createSubscription({
        ...(sub.device_id && sub.device_id !== "local"
          ? { device_id: sub.device_id }
          : {}),
        type: "poll",
        agent: sub.agent,
        external_session_id: sub.external_session_id,
        topic: sub.topic,
        max_consecutive_failures: sub.max_consecutive_failures,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: Event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await createSubscription({
        ...(deviceId !== "local" ? { device_id: deviceId } : {}),
        agent,
        external_session_id: external,
        ...(target ? { dsh_session_id: target } : {}),
        topic,
        max_consecutive_failures: Number(failures),
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return {
    deviceId,
    agent,
    external,
    target,
    topic,
    failures,
    candidates,
    targets,
    candidateLoading,
    candidateError,
    conflict,
    setExternal,
    setTarget,
    setTopic,
    setFailures,
    setConflict,
    changeDevice(value: string) {
      setDeviceId(value);
      setExternal("");
    },
    changeAgent(value: string) {
      setAgent(value);
      setExternal("");
    },
    refreshCandidates: () => setCandidateRevision((v) => v + 1),
    openCreate,
    createSubscription,
    continueConflict,
    restartConflict,
    resubscribe,
    submit,
  };
}
