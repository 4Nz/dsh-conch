import {
  createElement as h,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  createUnreadController,
  type UnreadController,
  type UnreadHost,
} from "./client/unread.js";
import {
  createSessionSubscriptionController,
  pausedSignature,
  type SessionSubscriptionController,
  type SessionSubscriptionItem,
} from "./client/subscription-controls.js";
import { TeamTaskRow } from "./client/team-task-row.js";
export { TeamRelaySettings } from "./client/team-settings.js";
import {
  agentName,
  formatStart,
  label,
  relAgo,
  type Rpc,
} from "./client/format.js";
import { panelCss } from "./client/styles.js";
import { agentMark, panelIcon } from "./client/panel-icons.js";
import { filterSelect } from "./client/drawer.js";
import {
  AgentRelayIcon,
  ConchGlyph,
  NotifyWatcher,
} from "./client/notifications.js";
import { renderInstallDrawer } from "./client/install-drawer.js";
import {
  renderRelayDetailDrawer,
  renderRelayTab,
} from "./client/relay-tab.js";
import type {
  RelayRecord, RelayGroup, RelayPage, RelayCounts, RelayCursor, RelayFilterState,
} from "./relay-history.js";
import {
  renderGeneralSettingsPane,
  snapshotToDraft,
  type AliasAgentDraft,
  type AliasSnapshotView,
  type CleanupSettingsView,
} from "./client/aliases-pane.js";
import {
  renderConflictDrawer,
  renderCreateDrawer,
  renderDetailDrawer,
  renderEditDrawer,
  renderEventSection,
  renderSendDrawer,
  renderStopDrawer,
} from "./client/panel-drawers.js";
import { ConchSettingsSection } from "./client/settings-section.js";
import {
  hasCapability,
  isLockConflictError,
  type AgentCapabilityItem,
  type PageCursor,
  type RelayCall,
  type RouteView,
  type SetupOverview,
  type SubscriptionView,
} from "./client/types.js";
import {
  renderSetupBanner,
  useSetupDrawer,
} from "./client/use-setup-drawer.js";
import { useCreateDrawer } from "./client/use-create-drawer.js";
import { useDetailDrawer } from "./client/use-detail-drawer.js";

export const inject = [
  "slots",
  "connection",
  "uiWorkspace",
  "sessions",
  "layout",
];
const PANEL_ID = "agent-relay";

interface PanelProps {
  rpc: Rpc;
  openSession: (id: string) => void;
}

export function AgentRelayPanel({ rpc, openSession }: PanelProps) {
  const [routes, setRoutes] = useState<RouteView[]>([]);
  const [routeCursor] = useState<string | null>(null);
  const [, setRouteNext] = useState<string | null>(null);
  const [, setRouteError] = useState("");
  const [items, setItems] = useState<SubscriptionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState({ agent: "", status: "", type: "" });
  const [cursor, setCursor] = useState<PageCursor | null>(null);
  const [cursorStack, setCursorStack] = useState<(PageCursor | null)[]>([]);
  const [next, setNext] = useState<PageCursor | null>(null);
  const [drawer, setDrawer] = useState("");
  const [selected, setSelected] = useState("");
  const [capabilities, setCapabilities] = useState<AgentCapabilityItem[]>([]);
  const [lockConflict, setLockConflict] = useState(false);
  const [retryingLock, setRetryingLock] = useState(false);
  const [tab, setTab] = useState<"subscriptions" | "relay" | "setup">(
    "subscriptions",
  );
  const [relayRecords, setRelayRecords] = useState<RelayRecord[]>([]);
  const [relayCounts, setRelayCounts] = useState<RelayCounts | undefined>(undefined);
  const [relayPage, setRelayPage] = useState(1);
  const [relayPageSize, setRelayPageSize] = useState(10);
  // 第 1 页从 null 开始。已访问页保留原游标，避免新增接力把历史页整体向后挤。
  const [relayCursors, setRelayCursors] = useState<(RelayCursor | null)[]>([null]);
  const [relayIndexed, setRelayIndexed] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [relayLoading, setRelayLoading] = useState(false);
  const [relayError, setRelayError] = useState("");
  const relayRevision = useRef(0);
  const [relayFilter, setRelayFilter] = useState<RelayFilterState>("all");
  const [expandedRelayGroups, setExpandedRelayGroups] = useState<string[]>(
    [],
  );
  const [selectedRelay, setSelectedRelay] = useState<{
    group: RelayGroup;
    branch: RelayRecord | null;
  } | null>(null);
  const [aliasSnapshot, setAliasSnapshot] = useState<AliasSnapshotView | null>(
    null,
  );
  const [aliasDraft, setAliasDraft] = useState<Record<string, AliasAgentDraft>>(
    {},
  );
  const [aliasLoading, setAliasLoading] = useState(false);
  const [aliasSaving, setAliasSaving] = useState(false);
  const [aliasError, setAliasError] = useState("");
  const [aliasMessage, setAliasMessage] = useState("");
  const [editingAliases, setEditingAliases] = useState<string | null>(null);
  const aliasDirty = useRef(false);
  const [cleanupSettings, setCleanupSettings] =
    useState<CleanupSettingsView | null>(null);
  const [savedCleanupSettings, setSavedCleanupSettings] =
    useState<CleanupSettingsView | null>(null);
  const [cleanupLoading, setCleanupLoading] = useState(false);
  const [cleanupSaving, setCleanupSaving] = useState(false);
  const [cleanupError, setCleanupError] = useState("");
  const [cleanupMessage, setCleanupMessage] = useState("");
  const cleanupDirty = useRef(false);
  const revision = useRef(0);
  const [refreshVersion, setRefreshVersion] = useState(0);

  const triggerRefresh = () => setRefreshVersion((v) => v + 1);
  const creating = drawer === "create";
  const current =
    drawer === "route"
      ? routes.find((route) => route.id === selected)
      : items.find((s) => s.id === selected);

  const call: RelayCall = async (endpoint, payload = {}) => {
    const response = await rpc.call("/api", `agent-relay/${endpoint}`, payload);
    if (!response.ok)
      throw Object.assign(
        Error(response.error?.message ?? "操作失败"),
        response.error,
      );
    return response.value;
  };

  async function openReceiver(id: string) {
    setBusy(true);
    setError("");
    try {
      const result = await call<{ id?: string; status?: string }>(
        "dsh_session_status",
        { dsh_session_id: id },
      );
      if (result?.status === "archived")
        throw new Error(
          "该 DSH 接收会话已归档，请先在 DSH 中恢复该会话，再打开。历史接收目标保持不变。",
        );
      if (result?.status === "missing")
        throw new Error(
          "该 DSH 接收会话不存在或已删除，无法打开。不会自动新建会话或跳转到其他接收会话。",
        );
      if (result?.status !== "available" || result.id !== id)
        throw new Error("无法确认 DSH 接收会话状态，请刷新页面后重试。");
      openSession(id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  let closeDrawer = () => {};

  const setup = useSetupDrawer({
    call,
    active: tab === "setup",
    drawer,
    setDrawer,
    onOpenSetup: () => setTab("setup"),
    setError,
    setNotice,
  });

  const create = useCreateDrawer({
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
    closeDrawer: () => closeDrawer(),
    openReceiver,
  });

  const detail = useDetailDrawer({
    call,
    drawer,
    current,
    capabilities,
    failures: create.failures,
    setBusy,
    setError,
    setNotice,
    triggerRefresh,
    closeDrawer: () => closeDrawer(),
  });

  closeDrawer = () => {
    detail.bumpGenerations();
    create.setConflict(null);
    setDrawer("");
  };

  async function refresh() {
    const version = ++revision.current;
    setLoading(true);
    try {
      const result = await call<{
        items: SubscriptionView[];
        next_cursor: PageCursor | null;
      }>("list", {
        ...Object.fromEntries(Object.entries(filter).filter(([, v]) => v)),
        cursor,
        limit: 10,
      });
      if (version === revision.current) {
        setLockConflict(false);
        setItems(result.items);
        setNext(result.next_cursor);
        setError("");
      }
    } catch (e) {
      if (version === revision.current) {
        if (isLockConflictError(e)) setLockConflict(true);
        setError((e as Error).message);
      }
    } finally {
      if (version === revision.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (drawer !== "route") return;
    let live = true;
    void call<{ items?: RouteView[]; next_cursor?: string | null }>("routes", {
      cursor: routeCursor,
      limit: 20,
    })
      .then((page) => {
        if (live) {
          setRoutes(page?.items ?? []);
          setRouteNext(page?.next_cursor ?? null);
          setRouteError("");
        }
      })
      .catch((e) => {
        if (live) setRouteError((e as Error).message);
      });
    return () => {
      live = false;
    };
  }, [drawer, routeCursor, refreshVersion]);

  useEffect(() => {
    void refresh();
    return () => {
      revision.current++;
    };
  }, [filter, cursor, refreshVersion]);

  function resetRelayPage(filter: RelayFilterState, size: number) {
    if (filter === relayFilter && size === relayPageSize) return;
    setRelayFilter(filter);
    setRelayPageSize(size);
    setRelayPage(1);
    setRelayCursors([null]);
    setExpandedRelayGroups([]);
    if (relayPage !== 1 || size !== relayPageSize) setRelayRecords([]);
    if (panelRef.current) panelRef.current.scrollTop = 0;
  }

  async function refreshRelayRecords(page = relayPage, quiet = false) {
    const start = relayCursors[page - 1];
    if (start === undefined) return;
    const version = ++relayRevision.current;
    if (!quiet) setRelayLoading(true);
    try {
      const readPage = (cursor: RelayCursor | null) => call<RelayPage>("relay_records", {
        limit: relayPageSize, cursor, filter: relayFilter, include_page_cursors: true,
      });
      let value = await readPage(start);
      if (version !== relayRevision.current) return;
      // 正在看的历史页可能已被清理，避免停留在无法翻回的空页。
      if (page > 1 && !value.items.length) {
        page = 1;
        value = await readPage(null);
      }
      if (version !== relayRevision.current) return;
      if (page !== relayPage) {
        setExpandedRelayGroups([]);
        if (panelRef.current) panelRef.current.scrollTop = 0;
      }
      // 尚未重载服务端的旧宿主只返回下一页游标，仍可前后翻页。
      const following = value.following_cursors ?? (value.next_cursor ? [value.next_cursor] : []);
      setRelayIndexed(value.following_cursors !== undefined);
      setRelayCursors([...relayCursors.slice(0, page), ...following]);
      setRelayPage(page);
      setRelayError("");
      setRelayCounts(value.counts);
      setRelayRecords(value.items ?? []);
    } catch (e) {
      if (version === relayRevision.current) setRelayError((e as Error).message);
    } finally {
      if (version === relayRevision.current) setRelayLoading(false);
    }
  }

  useEffect(() => {
    if (tab !== "relay") {
      setRelayLoading(false);
      return;
    }
    void refreshRelayRecords();
    return () => { relayRevision.current++; };
  }, [tab, refreshVersion, relayFilter, relayPageSize]);

  useEffect(() => {
    if (tab !== "relay" || relayLoading || relayPage !== 1 || typeof document === "undefined") return;
    let pending = false;
    const timer = setInterval(async () => {
      if (pending || document.visibilityState !== "visible") return;
      pending = true;
      await refreshRelayRecords(1, true);
      pending = false;
    }, 5_000);
    return () => clearInterval(timer);
  }, [tab, relayLoading, relayPage, relayPageSize, relayFilter]);

  useEffect(() => {
    if (tab !== "setup" || setup.installAgent !== "general" || aliasDirty.current) return;
    let live = true;
    setAliasLoading(true);
    setAliasError("");
    setAliasMessage("");
    void call<AliasSnapshotView>("agent_aliases", {})
      .then((value) => {
        if (!live || !value || aliasDirty.current) return;
        setAliasSnapshot(value);
        setAliasDraft(snapshotToDraft(value));
      })
      .catch((e) => {
        if (live) setAliasError((e as Error).message);
      })
      .finally(() => {
        if (live) setAliasLoading(false);
      });
    return () => {
      live = false;
    };
  }, [tab, setup.installAgent]);

  useEffect(() => {
    if (tab !== "setup" || setup.installAgent !== "general" || cleanupDirty.current) return;
    let live = true;
    setCleanupLoading(true);
    setCleanupError("");
    setCleanupMessage("");
    void call<CleanupSettingsView>("cleanup_settings", {})
      .then((value) => {
        if (!live || !value || typeof value.auto_cleanup !== "boolean") return;
        cleanupDirty.current = false;
        setCleanupSettings(value);
        setSavedCleanupSettings(value);
      })
      .catch((e) => {
        if (live) setCleanupError((e as Error).message);
      })
      .finally(() => {
        if (live) setCleanupLoading(false);
      });
    return () => {
      live = false;
    };
  }, [tab, setup.installAgent]);

  async function saveAliases(agents?: AliasSnapshotView["agents"]) {
    setAliasSaving(true);
    setAliasError("");
    setAliasMessage("");
    try {
      const saved = await call<AliasSnapshotView>(
        "agent_aliases_save",
        agents ? { agents } : { reset: true },
      );
      if (saved) {
        aliasDirty.current = false;
        setEditingAliases(null);
        setAliasSnapshot(saved);
        setAliasDraft(snapshotToDraft(saved));
      }
      setAliasMessage(
        agents ? "已保存昵称配置并同步规则。" : "已恢复默认六方昵称并同步规则。",
      );
    } catch (e) {
      setAliasError((e as Error).message);
    } finally {
      setAliasSaving(false);
    }
  }

  useEffect(() => {
    void call<AgentCapabilityItem[]>("agents")
      .then((value) => {
        setLockConflict(false);
        setCapabilities(value);
      })
      .catch((e) => {
        if (isLockConflictError(e)) setLockConflict(true);
        setError((e as Error).message);
      });
    void call<SetupOverview>("setup_overview", {})
      .then((value) => {
        if (value && Array.isArray(value.agents)) setup.setSetupOverview(value);
      })
      .catch(() => {});
  }, []);

  async function retryRuntime() {
    setRetryingLock(true);
    setError("");
    setNotice("");
    try {
      await call("runtime_retry", {});
      setLockConflict(false);
      setNotice("已连接当前 DSH 实例。");
      void call<AgentCapabilityItem[]>("agents")
        .then(setCapabilities)
        .catch((e) => setError((e as Error).message));
      void setup.refreshSetupOverview(true);
      triggerRefresh();
    } catch (e) {
      if (isLockConflictError(e)) setLockConflict(true);
      setError((e as Error).message);
    } finally {
      setRetryingLock(false);
    }
  }

  async function action(endpoint: string, id: string) {
    setBusy(true);
    setError("");
    try {
      const value = await call<{ status?: string }>(endpoint, {
        subscription_id: id,
      });
      setNotice(
        endpoint === "check" ? label(value.status ?? "") : "订阅已更新。",
      );
      triggerRefresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function stopCurrent(id: string) {
    setBusy(true);
    setError("");
    try {
      await call("stop", { subscription_id: id });
      setNotice("关注已结束；后续 push 仍送原会话，可单独屏蔽。");
      triggerRefresh();
      setDrawer("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function muteRoute(sub: SubscriptionView | RouteView) {
    setBusy(true);
    setError("");
    try {
      await call("mute", {
        agent: sub.agent,
        external_session_id: sub.external_session_id,
        muted: !sub.muted,
      });
      setRoutes((previous) =>
        previous.map((route) =>
          route.agent === sub.agent &&
          route.external_session_id === sub.external_session_id
            ? { ...route, muted: !sub.muted }
            : route,
        ),
      );
      setNotice(
        sub.muted
          ? "已恢复接收 Agent 消息，原批次按原状态恢复。"
          : "已暂停接收 Agent 消息，事件仍保留；历史关注继续。",
      );
      triggerRefresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function removeSubscription(sub: SubscriptionView) {
    setBusy(true);
    setError("");
    try {
      await call("delete_subscription", { subscription_id: sub.id });
      setNotice("订阅已删除。");
      if (selected === sub.id) {
        setSelected("");
        setDrawer("");
      }
      triggerRefresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function cleanupOld() {
    setBusy(true);
    setError("");
    try {
      const value = await call<{
        subscriptions: number;
        notifications: number;
        messages: number;
      }>("cleanup_subscriptions", {});
      setNotice(
        `已清理：删除订阅 ${value.subscriptions} 条、通知 ${value.notifications} 条、消息 ${value.messages} 条。`,
      );
      setCursorStack([]);
      setCursor(null);
      triggerRefresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveCleanupSettings() {
    if (!cleanupSettings) return;
    setCleanupSaving(true);
    setCleanupError("");
    setCleanupMessage("");
    try {
      const saved = await call<CleanupSettingsView>("cleanup_settings_save", {
        auto_cleanup: cleanupSettings.auto_cleanup,
        relay_retention_days: cleanupSettings.relay_retention_days,
        subscription_retention_days: cleanupSettings.subscription_retention_days,
      });
      cleanupDirty.current = false;
      setCleanupSettings(saved);
      setSavedCleanupSettings(saved);
      setCleanupMessage("清理设置已保存。现有记录不会立即删除。");
    } catch (e) {
      setCleanupError((e as Error).message);
    } finally {
      setCleanupSaving(false);
    }
  }

  const setFilterField = (
    key: "agent" | "status" | "type",
    value: string,
  ) => {
    setFilter({ ...filter, [key]: value });
    setCursorStack([]);
    setCursor(null);
  };

  const controls = (sub: SubscriptionView) =>
    h(
      "div",
      { className: "actions" },
      sub.dsh_session_id &&
        h(
          "button",
          {
            disabled: busy,
            title: "打开这条订阅原来绑定的 DSH 接收会话",
            onClick: () => openReceiver(sub.dsh_session_id!),
          },
          "打开 DSH 接收会话",
        ),
      sub.status === "active" &&
        sub.type === "poll" &&
        h(
          "button",
          {
            disabled: busy,
            title: "读取增量事实，由 DSH 按关注主题判断是否汇报或结束",
            onClick: () => void action("check", sub.id),
          },
          "立即检查",
        ),
      sub.status !== "ended" &&
        h(
          "button",
          {
            disabled: busy,
            onClick: () =>
              void action(sub.status === "paused" ? "resume" : "pause", sub.id),
          },
          sub.status === "paused" ? "继续关注" : "暂停",
        ),
      // push 不进行历史检查；如需关注历史，通过新建关注显式开启。
      sub.status === "ended" &&
        sub.type === "poll" &&
        h(
          "button",
          {
            disabled: busy,
            onClick: () => void create.resubscribe(sub),
          },
          "重新订阅",
        ),
      h(
        "details",
        { className: "more-actions" },
        h("summary", null, "更多操作"),
        h(
          "div",
          { className: "row" },
          sub.status !== "ended" &&
            h(
              "button",
              {
                disabled: busy,
                onClick: () => {
                  setSelected(sub.id);
                  setDrawer("stop");
                },
              },
              "结束关注",
            ),
          h(
            "button",
            {
              disabled: busy,
              title: sub.muted
                ? "恢复接收该外部会话的主动通知"
                : "暂停接收该外部会话的主动通知；保留已记录事件，不停止历史订阅检查",
              onClick: () => void muteRoute(sub),
            },
            sub.muted ? "恢复接收 Agent 消息" : "暂停接收 Agent 消息",
          ),
          h(
            "button",
            {
              disabled: busy,
              className: "danger-btn",
              title: "删除该订阅及其关联通知与普通消息",
              onClick: () => {
                if (
                  window.confirm(
                    `删除订阅「${sub.external_session_title ?? sub.external_session_id}」及其关联通知与普通消息？接力记录将保留。此操作不可恢复。`,
                  )
                )
                  void removeSubscription(sub);
              },
            },
            "删除",
          ),
        ),
      ),
    );

  const subStatusMeta = (sub: SubscriptionView): { dot: string; text: string } => {
    if (sub.status === "paused") return { dot: "warn", text: "已暂停" };
    if (sub.status === "ended") return { dot: "muted", text: "已结束" };
    const batchState = sub.decision_batch?.state;
    if (batchState === "unknown_attention") return { dot: "warn", text: "待核对" };
    if (batchState === "needs_attention") return { dot: "warn", text: "需处理" };
    if (sub.last_check_status === "error") return { dot: "warn", text: "检查异常" };
    if (sub.muted) return { dot: "warn", text: "已静音" };
    if (sub.type === "push") return { dot: "ok", text: "接收中" };
    return { dot: "run", text: "订阅中" };
  };

  const renderSubscriptionRow = (sub: SubscriptionView) => {
    const meta = subStatusMeta(sub);
    const ts = sub.last_checked_at ?? sub.created_at;
    return h(
      "button",
      {
        key: sub.id,
        type: "button",
        className: "list-row",
        "data-dsh-part": "subscription-row",
        onClick: () => {
          detail.resetSnapshot();
          setSelected(sub.id);
          setDrawer("detail");
        },
      },
      h(
        "span",
        { className: "row-left" },
        h("span", { className: "agent-col" }, agentMark(sub.agent), agentName(sub.agent)),
        h(
          "span",
          { className: "row-title", title: sub.external_session_title || sub.external_session_id },
          sub.external_session_title || sub.external_session_id,
        ),
      ),
      h(
        "span",
        { className: "row-right" },
        h(
          "span",
          { className: "status-inline" },
          h("span", { className: `status-dot dot-${meta.dot}` }),
          meta.text,
        ),
        h(
          "span",
          { className: "time-col", title: formatStart(ts) },
          relAgo(ts),
        ),
        h("span", { className: "chev" }, panelIcon("next")),
      ),
    );
  };

  const activeSub =
    current && current.kind !== "route" ? (current as SubscriptionView) : null;
  const activeSubCount = items.filter((s) => s.status === "active").length;
  const hasSetupAttention = Boolean(setup.setupOverview?.needs_attention);
  const filtered = Boolean(filter.agent || filter.type || filter.status);
  const clearFilters = () => {
    setFilter({ agent: "", status: "", type: "" });
    setCursorStack([]);
    setCursor(null);
  };

  const starLink = h(
    "a",
    {
      href: "https://github.com/4Nz/dsh-conch",
      target: "_blank",
      rel: "noopener noreferrer",
      className: "btn-star",
      "data-dsh-part": "star-link",
      "aria-label": "点个 star",
      title: "前往 GitHub 为 Conch 海螺点个 Star",
    },
    h(
      "span",
      { className: "star-ico", "aria-hidden": "true" },
      h(
        "svg",
        {
          viewBox: "0 0 24 24",
          width: "13",
          height: "13",
          fill: "currentColor",
          xmlns: "http://www.w3.org/2000/svg",
        },
        h("path", {
          d: "M12 2.4l2.92 5.91 6.53.95-4.72 4.6 1.11 6.5L12 17.28l-5.84 3.08 1.11-6.5-4.72-4.6 6.53-.95L12 2.4z",
        }),
      ),
    ),
    "点个 star",
  );

  const issueLink = h(
    "a",
    {
      href: "https://github.com/4Nz/dsh-conch/issues/new",
      target: "_blank",
      rel: "noopener noreferrer",
      className: "btn-feedback",
      "data-dsh-part": "issue-link",
      "aria-label": "反馈 Issue",
      title: "前往 GitHub 提交问题或反馈",
    },
    h(
      "span",
      { className: "issue-ico", "aria-hidden": "true" },
      h(
        "svg",
        {
          viewBox: "0 0 24 24",
          width: "14",
          height: "14",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: "1.8",
          strokeLinecap: "round",
          strokeLinejoin: "round",
          xmlns: "http://www.w3.org/2000/svg",
        },
        h("path", { d: "M12 3.5 20 8v8l-8 4.5L4 16V8l8-4.5Z" }),
        h("path", { d: "M12 8v5m0 3h.01" }),
      ),
    ),
    "反馈 Issue",
  );

  const generalPane = renderGeneralSettingsPane({
    snapshot: aliasSnapshot,
    draft: aliasDraft,
    editingAliases,
    onEditAliases: setEditingAliases,
    loading: aliasLoading,
    saving: aliasSaving,
    error: aliasError,
    message: aliasMessage,
    busy,
    onChangeDraft: (id, patch) => {
      aliasDirty.current = true;
      setAliasMessage("");
      setAliasError("");
      setAliasDraft((prev) => ({
        ...prev,
        [id]: { ...prev[id], ...patch },
      }));
    },
    onSave: (agents) => void saveAliases(agents),
    onReset: () => void saveAliases(),
    onCleanupOld: () => void cleanupOld(),
    cleanupSettings,
    savedCleanupSettings,
    cleanupLoading,
    cleanupSaving,
    cleanupDirty: cleanupDirty.current,
    cleanupError,
    cleanupMessage,
    onChangeCleanupSettings: (patch) => {
      cleanupDirty.current = true;
      setCleanupMessage("");
      setCleanupError("");
      setCleanupSettings((previous) =>
        previous ? { ...previous, ...patch } : previous,
      );
    },
    onSaveCleanupSettings: () => void saveCleanupSettings(),
  });

  return h(
    "div",
    {
      className: "ar",
      ref: panelRef,
      "data-dsh-plugin": "@nz_in_dva/dsh-conch",
      "data-dsh-part": "panel",
    },
    h("style", null, panelCss),
    h(
      "header",
      { className: "topbar" },
      h(
        "div",
        { className: "topbar-left" },
        h(
          "nav",
          { className: "tabs", "aria-label": "海螺主导航" },
          h(
            "button",
            {
              type: "button",
              className: `tab-btn${tab === "subscriptions" ? " active" : ""}`,
              "data-dsh-part": "panel-tab",
              "data-tab": "subscriptions",
              "aria-current": tab === "subscriptions" ? "page" : undefined,
              onClick: () => setTab("subscriptions"),
            },
            "订阅",
            activeSubCount > 0 &&
              h("span", { className: "tab-count", title: "当前页进行中的订阅" }, String(activeSubCount)),
          ),
          h(
            "button",
            {
              type: "button",
              className: `tab-btn${tab === "relay" ? " active" : ""}`,
              "data-dsh-part": "panel-tab",
              "data-tab": "relay",
              "aria-current": tab === "relay" ? "page" : undefined,
              onClick: () => setTab("relay"),
            },
            "接力",
            (relayCounts?.all ?? relayRecords.length) > 0 &&
              h("span", { className: "tab-count", title: "接力任务总数" }, String(relayCounts?.all ?? relayRecords.length)),
          ),
          h(
            "button",
            {
              type: "button",
              className: `tab-btn${tab === "setup" ? " active" : ""}`,
              "data-dsh-part": "panel-tab",
              "data-tab": "setup",
              "aria-current": tab === "setup" ? "page" : undefined,
              disabled: lockConflict || retryingLock,
              onClick: () => {
                if (tab === "setup") return;
                if (setup.installAgent === "general") setTab("setup");
                else setup.openInstallDrawer("general");
              },
            },
            "配置",
            hasSetupAttention &&
              h("span", {
                className: "status-dot dot-warn",
                title: "前置接入有待处理项",
              }),
          ),
        ),
      ),
      h(
        "div",
        { className: "topbar-actions" },
        starLink,
        issueLink,
        tab === "setup"
          ? h(
              "button",
              {
                type: "button",
                className: "primary",
                disabled:
                  busy ||
                  setup.installBusy ||
                  setup.setupSyncBusy ||
                  lockConflict ||
                  retryingLock,
                onClick: () => void setup.syncAllSetup(),
              },
              setup.setupSyncBusy ? "正在同步…" : "一键修复全部",
            )
          : h(
              "button",
              {
                type: "button",
                className: "btn-subtle",
                "aria-label": lockConflict ? "重试连接" : "刷新",
                disabled: loading || relayLoading || busy || retryingLock,
                onClick: () =>
                  void (lockConflict
                    ? retryRuntime()
                    : tab === "relay"
                      ? refreshRelayRecords()
                      : refresh()),
              },
              panelIcon("refresh"),
              retryingLock
                ? "正在重试…"
                : loading || relayLoading
                  ? "加载中…"
                  : "刷新",
            ),
        tab === "subscriptions" &&
          h(
            "button",
            {
              type: "button",
              className: "primary",
              disabled: lockConflict || retryingLock,
              onClick: () => create.openCreate(),
            },
            panelIcon("plus"),
            "新建订阅",
          ),
      ),
    ),
    h(
      "div",
      { className: `body${tab === "setup" ? " body-wide" : ""}` },
      lockConflict
        ? h(
            "section",
            {
              className: "setup-banner attention",
              role: "alert",
              "data-dsh-part": "lock-conflict-banner",
            },
            h(
              "strong",
              null,
              error || "检测到另一个 DSH 实例正在运行，请先关闭后重试",
            ),
            h(
              "p",
              { className: "muted small" },
              "同一数据目录同一时间仅支持运行一个海螺实例（例如 Web 版 dsh web 与桌面端不可同时启用）。关闭另一个实例后点击下方「重试」即可恢复，无需重装插件。",
            ),
            h(
              "div",
              { className: "row" },
              h(
                "button",
                {
                  className: "primary",
                  disabled: retryingLock,
                  onClick: () => void retryRuntime(),
                },
                retryingLock ? "正在重试…" : "重试",
              ),
            ),
          )
        : error && h("div", { className: "error small", role: "alert" }, error),
      notice && h("div", { className: "notice small", role: "status" }, notice),
      tab !== "setup" &&
        setup.setupOverview?.show_banner &&
        renderSetupBanner(setup.setupOverview, {
          busy,
          setupSyncBusy: setup.setupSyncBusy,
          onSyncAll: () => void setup.syncAllSetup(),
          onOpenInstall: () => setup.openInstallDrawer(),
          onRefreshOverview: () => void setup.refreshSetupOverview(true),
          onDismiss: () => void setup.dismissSetupBanner(),
        }),
      tab === "subscriptions" &&
        h(
          "div",
          { "data-dsh-part": "subscriptions-tab" },
          h(
            "div",
            { className: "toolbar" },
            h(
              "div",
              { className: "filter-pills", role: "group", "aria-label": "状态筛选" },
              ...(
                [
                  ["", "全部"],
                  ["active", "进行中"],
                  ["paused", "已暂停"],
                  ["ended", "已结束"],
                ] as const
              ).map(([value, text]) =>
                h(
                  "button",
                  {
                    key: value || "all",
                    type: "button",
                    className: `filter-pill${filter.status === value ? " active" : ""}`,
                    "aria-pressed": filter.status === value,
                    onClick: () => setFilterField("status", value),
                  },
                  text,
                ),
              ),
            ),
            h(
              "div",
              { className: "row" },
              filterSelect(
                "Agent 筛选",
                filter.agent,
                (v) => setFilterField("agent", v),
                [
                  ["", "全部 Agent"],
                  ["claude", "Claude"],
                  ["codex", "Codex"],
                  ["agy", "Antigravity"],
                  ["hermes", "Hermes"],
                  ["grok", "Grok"],
                  ["doubao", "豆包"],
                ],
              ),
              filterSelect(
                "类型筛选",
                filter.type,
                (v) => setFilterField("type", v),
                [
                  ["", "全部类型"],
                  ["poll", "主动订阅"],
                  ["push", "主动通知"],
                ],
              ),
              h("button", {
                type: "button",
                className: "btn-subtle clear-filter",
                disabled: !filtered,
                onClick: clearFilters,
              }, "清除筛选"),
            ),
          ),
          !loading && !error && !items.length
            ? h(
                "div",
                { className: "list-box" },
                h(
                  "div",
                  { className: "empty-minimal" },
                  h(
                    "span",
                    { className: "empty-conch-logo", "aria-hidden": true },
                    ConchGlyph({ size: 40 }),
                  ),
                  h("strong", null, filtered ? "没有符合条件的订阅" : "暂无订阅"),
                  h(
                    "p",
                    { className: "muted small" },
                    filtered ? "请调整或清除筛选条件。" : "在 DSH 聊天中说明想关注的会话，或点击右上角「新建订阅」。",
                  ),
                ),
              )
            : h(
                "div",
                { className: "list-box" },
                items.length > 0 && h("div", { className: "list-head", "aria-hidden": true },
                  h("span", { className: "row-left" }, h("span", { className: "agent-col" }, "Agent"), "会话"),
                  h("span", { className: "row-right" }, h("span", { className: "status-inline" }, "状态"),
                    h("span", { className: "time-col" }, "检查 / 创建"), h("span", { className: "chev" })),
                ),
                ...items.map(renderSubscriptionRow),
              ),
          (cursor || cursorStack.length > 0 || next) &&
            h(
              "div",
              { className: "row pagination" },
              (cursor || cursorStack.length > 0) &&
                h(
                  "button",
                  {
                    onClick: () => {
                      const prev =
                        cursorStack.length > 0
                          ? cursorStack[cursorStack.length - 1]
                          : null;
                      setCursorStack((stack) => stack.slice(0, -1));
                      setCursor(prev);
                    },
                    disabled: loading,
                  },
                  "上一页",
                ),
              next &&
                h(
                  "button",
                  {
                    onClick: () => {
                      setCursorStack((stack) => [...stack, cursor]);
                      setCursor(next);
                    },
                    disabled: loading,
                  },
                  "下一页",
                ),
            ),
        ),
      tab === "relay" &&
        renderRelayTab({
          records: relayRecords,
          loading: relayLoading,
          error: relayError,
          filter: relayFilter,
          expanded: expandedRelayGroups,
          counts: relayCounts,
          page: relayPage,
          pageSize: relayPageSize,
          pageCount: relayIndexed ? relayCursors.length : undefined,
          hasNext: relayCursors.length > relayPage,
          onPage: (page) => void refreshRelayRecords(page),
          onPageSize: (size) => resetRelayPage(relayFilter, size),
          onChangeFilter: (filter) => resetRelayPage(filter, relayPageSize),
          onToggleGroup: (key) =>
            setExpandedRelayGroups((prev) =>
              prev.includes(key)
                ? prev.filter((item) => item !== key)
                : [...prev, key],
            ),
          onSelectBranch: (group, branch) => {
            setSelectedRelay({ group, branch });
            setDrawer("relay-detail");
          },
        }),
      tab === "setup" &&
        renderInstallDrawer({
          inline: true,
          generalPane,
          busy,
          installAgent: setup.installAgent,
          notifyCatalog: setup.notifyCatalog,
          optionalSkills: setup.optionalSkills,
          installBusy: setup.installBusy,
          setupSyncBusy: setup.setupSyncBusy,
          setupOverview: setup.setupOverview,
          setupReport: setup.setupReport,
          probe: setup.probe,
          doubaoAuth: setup.doubaoAuth,
          doubaoModeConfig: setup.doubaoModeConfig,
          doubaoModeBusy: setup.doubaoModeBusy,
          doubaoBusy: setup.doubaoBusy,
          doubaoError: setup.doubaoError,
          doubaoDistributing: setup.doubaoDistributing,
          onDoubaoAction: (action) => void setup.runDoubaoAction(action),
          onUpdateDoubaoMode: (patch) => void setup.updateDoubaoMode(patch),
          onLaunchDoubaoCliLogin: () => void setup.launchDoubaoCliLogin(),
          onInstallDoubaoToAgent: (target) =>
            void setup.installDoubaoSkillToAgent(target),
          onSyncAll: () => void setup.syncAllSetup(),
          installError: setup.installError,
          setupMessage: setup.setupMessage,
          onClose: () => setTab("subscriptions"),
          enableAgySandbox: setup.enableAgySandbox,
          onToggleSandbox: setup.setEnableAgySandbox,
          onChangeAgent: setup.changeAgent,
          onToggleOptionalSkill: setup.toggleOptionalSkill,
          onRunSetup: (endpoint) => void setup.runSetup(endpoint),
          onStartProbe: () => void setup.startProbe(),
        }),
    ),
    create.conflict &&
      renderConflictDrawer(create.conflict, {
        busy,
        onClose: closeDrawer,
        onClearConflict: () => create.setConflict(null),
        onContinue: () => void create.continueConflict(),
        onRestart: () => void create.restartConflict(),
      }),
    !create.conflict &&
      drawer === "create" &&
      renderCreateDrawer({
        agent: create.agent,
        external: create.external,
        target: create.target,
        topic: create.topic,
        failures: create.failures,
        candidates: create.candidates,
        targets: create.targets,
        candidateLoading: create.candidateLoading,
        candidateError: create.candidateError,
        doubaoCliEnabled: setup.setupOverview?.doubao?.mode === "cli",
        busy,
        onClose: closeDrawer,
        onSubmit: create.submit,
        onChangeAgent: create.changeAgent,
        onChangeExternal: create.setExternal,
        onRefreshCandidates: create.refreshCandidates,
        onChangeTarget: create.setTarget,
        onChangeTopic: create.setTopic,
        onChangeFailures: create.setFailures,
      }),
    drawer === "detail" &&
      activeSub &&
      renderDetailDrawer(activeSub, {
        busy,
        inspecting: detail.inspecting,
        snapshot: detail.snapshot,
        error,
        canSnapshot: hasCapability(capabilities, activeSub.agent, "snapshot"),
        canSend: detail.sendAllowed(activeSub),
        sendReasonText: detail.sendReason(activeSub),
        onClose: closeDrawer,
        onInspect: (sub) => void detail.inspect(sub),
        onOpenSend: () => {
          detail.setMessage("");
          setDrawer("send");
        },
        onOpenEdit: (sub) => {
          create.setFailures(String(sub.max_consecutive_failures));
          setDrawer("edit");
        },
        eventSection: renderEventSection(activeSub, {
          events: detail.events,
          eventNext: detail.eventNext,
          eventsLoading: detail.eventsLoading,
          eventsError: detail.eventsError,
          recoveredBatch: detail.recoveredBatch,
          onLoadMore: (sub, after) => void detail.loadEvents(sub, after),
          onReadBatch: (id) => void detail.readBatch(id),
        }),
        controls: controls(activeSub),
      }),
    drawer === "relay-detail" &&
      selectedRelay &&
      renderRelayDetailDrawer({
        group: selectedRelay.group,
        branch: selectedRelay.branch,
        records: relayRecords,
        error: relayError,
        loading: relayLoading,
        onRefresh: () => void refreshRelayRecords(),
        onClose: closeDrawer,
      }),
    drawer === "stop" &&
      activeSub &&
      renderStopDrawer(activeSub, {
        busy,
        onClose: closeDrawer,
        onConfirm: () => void stopCurrent(activeSub.id),
      }),
    drawer === "edit" &&
      activeSub &&
      renderEditDrawer(activeSub, {
        busy,
        failures: create.failures,
        error,
        onChangeFailures: create.setFailures,
        onClose: closeDrawer,
        onSave: (sub) => void detail.saveConfig(sub),
      }),
    drawer === "send" &&
      activeSub &&
      renderSendDrawer(activeSub, {
        busy,
        message: detail.message,
        error,
        canSend: detail.sendAllowed(activeSub),
        onChangeMessage: detail.setMessage,
        onClose: closeDrawer,
        onSend: (sub) => void detail.send(sub),
      }),

    drawer === "install" &&
      renderInstallDrawer({
        busy,
        installAgent: setup.installAgent,
        notifyCatalog: setup.notifyCatalog,
        optionalSkills: setup.optionalSkills,
        installBusy: setup.installBusy,
        setupSyncBusy: setup.setupSyncBusy,
        setupOverview: setup.setupOverview,
        setupReport: setup.setupReport,
        probe: setup.probe,
        doubaoAuth: setup.doubaoAuth,
        doubaoModeConfig: setup.doubaoModeConfig,
        doubaoModeBusy: setup.doubaoModeBusy,
        doubaoBusy: setup.doubaoBusy,
        doubaoError: setup.doubaoError,
        doubaoDistributing: setup.doubaoDistributing,
        onDoubaoAction: (action) => void setup.runDoubaoAction(action),
        onUpdateDoubaoMode: (patch) => void setup.updateDoubaoMode(patch),
        onLaunchDoubaoCliLogin: () => void setup.launchDoubaoCliLogin(),
        onInstallDoubaoToAgent: (target) =>
          void setup.installDoubaoSkillToAgent(target),
        onSyncAll: () => void setup.syncAllSetup(),
        installError: setup.installError,
        setupMessage: setup.setupMessage,
        onClose: closeDrawer,
        enableAgySandbox: setup.enableAgySandbox,
        onToggleSandbox: setup.setEnableAgySandbox,
        onChangeAgent: setup.changeAgent,
        onToggleOptionalSkill: setup.toggleOptionalSkill,
        onRunSetup: (endpoint) => void setup.runSetup(endpoint),
        onStartProbe: () => void setup.startProbe(),
      }),

  );
}

function UnreadWatcher({ unread }: { unread: UnreadController }) {
  useEffect(() => unread.start(), [unread]);
  return null;
}

function RelayUnreadDot({
  sessionId,
  unread,
}: {
  sessionId: string;
  unread: UnreadController;
}) {
  const receipts = useSyncExternalStore(unread.subscribe, unread.getSnapshot);
  if (!receipts.has(sessionId)) return null;
  return h("span", {
    role: "img",
    "aria-label": "外部消息未读",
    title: "外部消息未读",
    "data-dsh-part": "relay-unread",
    style: {
      display: "inline-block",
      width: 8,
      height: 8,
      borderRadius: "50%",
      backgroundColor: "#3b82f6",
    },
  });
}

function RelayUnreadHover({
  sessionId,
  unread,
}: {
  sessionId: string;
  unread: UnreadController;
}) {
  const receipts = useSyncExternalStore(unread.subscribe, unread.getSnapshot);
  return receipts.has(sessionId)
    ? h("span", null, "有未读的外部 Agent 消息")
    : null;
}

function formatSubSource(item: SessionSubscriptionItem): string {
  const title =
    item.external_session_title?.trim() || item.external_session_id.slice(0, 8);
  return `${agentName(item.agent)} · ${title}`;
}

function RelaySubscriptionAction({
  sessionId,
  subscriptions,
}: {
  sessionId: string;
  subscriptions: SessionSubscriptionController;
}) {
  const state = useSyncExternalStore(
    subscriptions.subscribe,
    subscriptions.getSnapshot,
  );
  const active = (state.bySession.get(sessionId) ?? []).filter(
    (item) => item.status === "active",
  );
  if (active.length === 0) return null;
  const busy = state.busySessions.has(sessionId);
  const title =
    active.length === 1
      ? `暂停订阅：${formatSubSource(active[0]!)}`
      : `暂停全部 ${active.length} 条活跃订阅（悬停卡片可逐条暂停）`;

  return h(
    "button",
    {
      type: "button",
      disabled: busy,
      "data-dsh-part": "relay-pause-subscription-action",
      title,
      "aria-label": title,
      onClick: (event: MouseEvent) => {
        event.stopPropagation();
        event.preventDefault();
        if (active.length === 1) {
          void subscriptions.pauseSession(sessionId, [active[0]!.id]);
        } else {
          void subscriptions.pauseSession(sessionId);
        }
      },
      style: {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 22,
        height: 22,
        padding: 0,
        border: "none",
        borderRadius: 6,
        background: "transparent",
        color: "inherit",
        opacity: busy ? 0.45 : 0.85,
        cursor: busy ? "wait" : "pointer",
      },
    },
    h(
      "svg",
      {
        viewBox: "0 0 16 16",
        width: "14",
        height: "14",
        fill: "none",
        xmlns: "http://www.w3.org/2000/svg",
        "aria-hidden": "true",
        focusable: "false",
      },
      h("rect", {
        x: "3.5",
        y: "3",
        width: "3",
        height: "10",
        rx: "1",
        fill: "currentColor",
      }),
      h("rect", {
        x: "9.5",
        y: "3",
        width: "3",
        height: "10",
        rx: "1",
        fill: "currentColor",
      }),
    ),
  );
}

function RelaySubscriptionHover({
  sessionId,
  subscriptions,
}: {
  sessionId: string;
  subscriptions: SessionSubscriptionController;
}) {
  const state = useSyncExternalStore(
    subscriptions.subscribe,
    subscriptions.getSnapshot,
  );
  const [expanded, setExpanded] = useState(false);
  const active = (state.bySession.get(sessionId) ?? []).filter(
    (item) => item.status === "active",
  );
  if (active.length === 0) return null;
  const busy = state.busySessions.has(sessionId);

  const stopEvent = (event: { stopPropagation(): void; preventDefault(): void }) => {
    event.stopPropagation();
    event.preventDefault();
  };

  if (active.length === 1) {
    const only = active[0]!;
    return h(
      "button",
      {
        type: "button",
        disabled: busy,
        "data-dsh-part": "relay-pause-subscription",
        title: `暂停订阅：${formatSubSource(only)}`,
        "aria-label": `暂停订阅：${formatSubSource(only)}`,
        onClick: (event: MouseEvent) => {
          stopEvent(event);
          void subscriptions.pauseSession(sessionId, [only.id]);
        },
        style: {
          marginTop: 6,
          padding: "2px 8px",
          fontSize: 11,
          lineHeight: "16px",
          borderRadius: 6,
          border: "1px solid rgba(255, 255, 255, 0.24)",
          background: "rgba(255, 255, 255, 0.1)",
          color: "var(--dsw-alias-hovercard-label-primary, inherit)",
          cursor: busy ? "wait" : "pointer",
        },
      },
      busy ? "暂停中…" : "暂停订阅",
    );
  }

  return h(
    "span",
    {
      "data-dsh-part": "relay-pause-subscription-group",
      onClick: (event: MouseEvent) => stopEvent(event),
      style: {
        display: "inline-flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: 4,
        marginTop: 6,
      },
    },
    h(
      "button",
      {
        type: "button",
        disabled: busy,
        "data-dsh-part": "relay-pause-subscription",
        title: `当前会话有 ${active.length} 条活跃订阅，点击选择暂停`,
        onClick: (event: MouseEvent) => {
          stopEvent(event);
          setExpanded((open) => !open);
        },
        style: {
          padding: "2px 8px",
          fontSize: 11,
          lineHeight: "16px",
          borderRadius: 6,
          border: "1px solid rgba(255, 255, 255, 0.24)",
          background: "rgba(255, 255, 255, 0.1)",
          color: "var(--dsw-alias-hovercard-label-primary, inherit)",
          cursor: busy ? "wait" : "pointer",
        },
      },
      busy ? "暂停中…" : `暂停订阅 (${active.length})`,
    ),
    expanded &&
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            gap: 4,
            padding: 6,
            borderRadius: 8,
            border: "1px solid rgba(255, 255, 255, 0.18)",
            background:
              "var(--dsw-alias-hovercard-bg, rgba(15, 23, 42, 0.94))",
            color: "var(--dsw-alias-hovercard-label-primary, #f8fafc)",
            boxShadow: "0 4px 12px rgba(15, 23, 42, 0.28)",
            minWidth: 180,
          },
        },
        ...active.map((item) =>
          h(
            "button",
            {
              key: item.id,
              type: "button",
              disabled: busy,
              onClick: (event: MouseEvent) => {
                stopEvent(event);
                setExpanded(false);
                void subscriptions.pauseSession(sessionId, [item.id]);
              },
              style: {
                textAlign: "left",
                padding: "3px 6px",
                fontSize: 11,
                borderRadius: 5,
                border: "none",
                background: "transparent",
                color: "var(--dsw-alias-hovercard-label-primary, inherit)",
                cursor: busy ? "wait" : "pointer",
              },
            },
            `暂停 · ${formatSubSource(item)}`,
          ),
        ),
        h(
          "button",
          {
            type: "button",
            disabled: busy,
            onClick: (event: MouseEvent) => {
              stopEvent(event);
              setExpanded(false);
              void subscriptions.pauseSession(sessionId);
            },
            style: {
              textAlign: "left",
              padding: "3px 6px",
              fontSize: 11,
              fontWeight: 600,
              borderRadius: 5,
              border: "none",
              borderTop: "1px solid rgba(255, 255, 255, 0.16)",
              background: "transparent",
              color: "#fbbf24",
              cursor: busy ? "wait" : "pointer",
            },
          },
          `全部暂停（${active.length} 条）`,
        ),
      ),
  );
}

function RelaySubscriptionOverlay({
  subscriptions,
}: {
  subscriptions: SessionSubscriptionController;
}) {
  useEffect(() => subscriptions.start(), [subscriptions]);
  const state = useSyncExternalStore(
    subscriptions.subscribe,
    subscriptions.getSnapshot,
  );
  const sessionId = state.activeSessionId;
  if (!sessionId) return null;
  const sessionItems = state.bySession.get(sessionId) ?? [];
  const paused = sessionItems.filter((item) => item.status === "paused");
  if (paused.length === 0) return null;
  const sig = pausedSignature(sessionItems);
  if (sig && state.dismissedSignatures.get(sessionId) === sig) return null;
  const busy = state.busySessions.has(sessionId);
  const summary =
    paused.length === 1
      ? `订阅已暂停（${formatSubSource(paused[0]!)}）`
      : `已有 ${paused.length} 条订阅暂停（${paused.map(formatSubSource).join("、")}）`;

  return h(
    "div",
    {
      role: "status",
      "aria-live": "polite",
      "data-dsh-part": "relay-subscription-notice",
      style: {
        position: "fixed",
        top: "var(--dsh-frame-overlay-top, 20px)",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 40,
        WebkitAppRegion: "no-drag",
        display: "flex",
        alignItems: "center",
        gap: 10,
        maxWidth: "min(680px, calc(100vw - 48px))",
        padding: "8px 12px",
        borderRadius: 10,
        border: "1px solid rgba(217, 119, 6, 0.35)",
        background: "rgba(255, 251, 235, 0.96)",
        color: "#78350f",
        boxShadow: "0 6px 18px rgba(15, 23, 42, 0.12)",
        fontSize: 12,
        lineHeight: "18px",
      },
    },
    h(
      "span",
      { style: { flex: 1, minWidth: 0 } },
      `系统提示 · ${summary}。固定 24 小时截止不顺延，不会触发额外检查；可在「海螺」或右侧点击恢复。`,
    ),
    ...paused.slice(0, 2).map((item) =>
      h(
        "button",
        {
          key: item.id,
          type: "button",
          disabled: busy,
          "data-dsh-part": "relay-resume-subscription",
          onClick: () => void subscriptions.resumeSubscription(sessionId, item.id),
          style: {
            flexShrink: 0,
            padding: "3px 9px",
            borderRadius: 6,
            border: "1px solid rgba(217, 119, 6, 0.45)",
            background: "#fff",
            color: "#92400e",
            fontSize: 12,
            cursor: busy ? "wait" : "pointer",
          },
        },
        paused.length === 1
          ? busy
            ? "恢复中…"
            : "继续关注"
          : `继续 · ${agentName(item.agent)}`,
      ),
    ),
    h(
      "button",
      {
        type: "button",
        "aria-label": "关闭提示",
        onClick: () => subscriptions.dismissBanner(sessionId),
        style: {
          flexShrink: 0,
          padding: "0 4px",
          border: "none",
          background: "transparent",
          color: "#92400e",
          fontSize: 14,
          cursor: "pointer",
        },
      },
      "×",
    ),
  );
}

interface RelayClientContext {
  slots: {
    inject(name: string, callback: () => () => void): () => void;
    register(options: unknown, component: unknown): () => void;
  };
  connection: { rpc: Rpc };
  uiWorkspace: { openSession(id: string): void };
  sessions: UnreadHost["sessions"];
  layout: UnreadHost["layout"];
}

export function apply(ctx: RelayClientContext): void {
  for (const key of ["relay_team_dispatch", "relay_team_status"]) {
    ctx.slots.inject("tool.call.toolview", () =>
      ctx.slots.register({ name: "tool.call.toolview", key }, TeamTaskRow),
    );
  }
  const hostEvents = {
    sessions: ctx.sessions,
    layout: ctx.layout,
    visible: () =>
      document.visibilityState === "visible" && document.hasFocus(),
    onVisibilityChange(listener: () => void) {
      document.addEventListener("visibilitychange", listener);
      window.addEventListener("focus", listener);
      return () => {
        document.removeEventListener("visibilitychange", listener);
        window.removeEventListener("focus", listener);
      };
    },
    every(listener: () => void) {
      const timer = setInterval(listener, 5_000);
      return () => clearInterval(timer);
    },
  };
  const unread = createUnreadController(ctx.connection.rpc, hostEvents);
  const sessionSubscriptions = createSessionSubscriptionController(
    ctx.connection.rpc,
    hostEvents,
  );
  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "agent-relay.notify-watcher",
        order: 5,
        inject: () => ({
          rpc: ctx.connection.rpc,
          openSession: (id: string) => ctx.uiWorkspace.openSession(id),
        }),
      },
      NotifyWatcher,
    ),
  );
  for (const [name, component] of [
    ["shell.overlay", UnreadWatcher],
    ["sidebar.session.row.leading", RelayUnreadDot],
    ["sidebar.session.row.hover", RelayUnreadHover],
  ] as const) {
    ctx.slots.inject(name, () =>
      ctx.slots.register(
        {
          name,
          id: "agent-relay.unread",
          order: 10,
          inject: () => ({ unread }),
        },
        component,
      ),
    );
  }
  for (const [name, id, order, component] of [
    [
      "shell.overlay",
      "agent-relay.subscription-overlay",
      20,
      RelaySubscriptionOverlay,
    ],
    [
      "sidebar.workspaces.session.row.action",
      "agent-relay.subscription-pause-action",
      50,
      RelaySubscriptionAction,
    ],
    [
      "sidebar.session.row.hover",
      "agent-relay.subscription-pause",
      20,
      RelaySubscriptionHover,
    ],
  ] as const) {
    ctx.slots.inject(name, () =>
      ctx.slots.register(
        {
          name,
          id,
          order,
          inject: () => ({ subscriptions: sessionSubscriptions }),
        },
        component,
      ),
    );
  }
  ctx.slots.inject("settings.section.icon", () =>
    ctx.slots.register(
      {
        name: "settings.section.icon",
        id: "agent-relay-settings",
      },
      ConchGlyph,
    ),
  );
  ctx.slots.inject("settings.section", () =>
    ctx.slots.register(
      {
        name: "settings.section",
        id: "agent-relay-settings",
        order: 55,
        label: () => "Conch 海螺",
        inject: () => ({ rpc: ctx.connection.rpc }),
      },
      ConchSettingsSection,
    ),
  );
  ctx.slots.inject("main", () =>
    ctx.slots.inject("sidebar.panellist", () => {
      const stopMain = ctx.slots.register(
        {
          name: "main",
          key: PANEL_ID,
          inject: () => ({
            rpc: ctx.connection.rpc,
            openSession: (id: string) => ctx.uiWorkspace.openSession(id),
          }),
        },
        AgentRelayPanel,
      );
      try {
        const stopIcon = ctx.slots.register(
          {
            name: "sidebar.panellist",
            id: PANEL_ID,
            order: 50,
            label: () => "Conch 海螺",
            inject: () => ({
              rpc: ctx.connection.rpc,
              openSession: (id: string) => ctx.uiWorkspace.openSession(id),
            }),
          },
          AgentRelayIcon,
        );
        return () => {
          stopIcon();
          stopMain();
        };
      } catch (error) {
        stopMain();
        throw error;
      }
    }),
  );
}
