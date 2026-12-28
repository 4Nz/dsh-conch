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
  checkText,
  deliveryText,
  deliveryTone,
  expiryText,
  formatStart,
  frequencyText,
  label,
  planningText,
  typeLabel,
  type Rpc,
} from "./client/format.js";
import { panelCss } from "./client/styles.js";
import { filterSelect } from "./client/drawer.js";
import { AgentRelayIcon, NotifyWatcher } from "./client/notifications.js";
import { renderInstallDrawer } from "./client/install-drawer.js";
import {
  renderConflictDrawer,
  renderCreateDrawer,
  renderDetailDrawer,
  renderEditDrawer,
  renderEventSection,
  renderSendDrawer,
  renderStopDrawer,
} from "./client/panel-drawers.js";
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
    drawer,
    setDrawer,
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

  const setFilterField = (
    key: "agent" | "status" | "type",
    value: string,
  ) => {
    setFilter({ ...filter, [key]: value });
    setCursorStack([]);
    setCursor(null);
  };

  const controls = (sub: SubscriptionView, compact = false) =>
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
      !compact &&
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
      !compact &&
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
      !compact &&
        h(
          "button",
          {
            disabled: busy,
            title: "删除该订阅及其关联通知与消息",
            onClick: () => {
              if (
                window.confirm(
                  `删除订阅「${sub.external_session_title ?? sub.external_session_id}」及其关联通知与消息？此操作不可恢复。`,
                )
              )
                void removeSubscription(sub);
            },
          },
          "删除",
        ),
    );

  const renderRow = (sub: SubscriptionView) =>
    h(
      "tr",
      { key: sub.id },
      h(
        "td",
        null,
        h(
          "button",
          {
            className: "link title",
            onClick: () => {
              detail.resetSnapshot();
              setSelected(sub.id);
              setDrawer("detail");
            },
          },
          sub.external_session_title ?? sub.external_session_id,
        ),
        sub.external_cwd &&
          h(
            "div",
            { className: "muted small path", title: sub.external_cwd },
            sub.external_cwd,
          ),
      ),
      h(
        "td",
        null,
        h(
          "div",
          { className: "agent-stack" },
          h("span", { className: "agent-label" }, agentName(sub.agent)),
          h("span", { className: "type-label" }, typeLabel(sub.type)),
        ),
      ),
      h(
        "td",
        { className: "subscription-state" },
        h("span", { className: `badge state-${sub.status}` }, label(sub.status)),
        h("div", { className: "small muted" }, planningText(sub)),
        sub.muted ? h("div", { className: "small warn" }, "push 已屏蔽") : null,
      ),
      h(
        "td",
        { className: "frequency-cell" },
        h("div", { className: "small muted" }, frequencyText(sub)),
      ),
      h(
        "td",
        { className: "start-time" },
        h(
          "time",
          {
            dateTime: new Date(sub.created_at).toISOString(),
            title: "北京时间（Asia/Shanghai）",
          },
          formatStart(sub.created_at),
        ),
      ),
      h("td", { className: "small expiry" }, expiryText(sub)),
      h(
        "td",
        null,
        h(
          "div",
          {
            className: `small ${sub.last_check_status === "error" ? "warn" : "muted"}`,
          },
          checkText(sub),
        ),
      ),
      h(
        "td",
        { className: "message-cell" },
        h(
          "div",
          {
            className: `small ${deliveryTone(sub)}`,
            title: sub.notification?.delivery_error ?? "",
          },
          deliveryText(sub),
        ),
      ),
      h("td", null, controls(sub, true)),
    );

  const activeSub =
    current && current.kind !== "route" ? (current as SubscriptionView) : null;

  return h(
    "div",
    {
      className: "ar",
      "data-dsh-plugin": "@nz_in_dva/dsh-conch",
      "data-dsh-part": "panel",
    },
    h("style", null, panelCss),
    h(
      "header",
      null,
      h(
        "div",
        null,
        h("h1", null, "任务跟踪"),
        h("p", { className: "muted" }, "订阅外部 Agent 会话任务进度。"),
      ),
      h(
        "div",
        { className: "row" },
        h(
          "button",
          {
            disabled: lockConflict || retryingLock,
            onClick: () => setup.openInstallDrawer(),
          },
          setup.setupOverview?.needs_attention
            ? "前置安装接入（需处理）"
            : "前置安装接入",
        ),
        h(
          "button",
          {
            className: "primary",
            disabled: lockConflict || retryingLock,
            onClick: () => create.openCreate(),
          },
          "新建订阅",
        ),
      ),
    ),
    h(
      "div",
      { className: "body" },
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
        : error && h("div", { className: "error", role: "alert" }, error),
      notice && h("div", { className: "notice", role: "status" }, notice),
      setup.setupOverview?.show_banner &&
        renderSetupBanner(setup.setupOverview, {
          busy,
          setupSyncBusy: setup.setupSyncBusy,
          onSyncAll: () => void setup.syncAllSetup(),
          onOpenInstall: () => setup.openInstallDrawer(),
          onRefreshOverview: () => void setup.refreshSetupOverview(true),
          onDismiss: () => void setup.dismissSetupBanner(),
        }),
      h(
        "div",
        { className: "row between" },
        h("h2", null, "订阅"),
        h(
          "span",
          { className: "muted small" },
          `本页 ${items.length} 条${loading ? " · 加载中" : ""}`,
        ),
      ),
      h(
        "div",
        { className: "filters row" },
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
            ...(setup.setupOverview?.doubao?.mode === "cli"
              ? ([["doubao", "豆包 (CLI)"]] as [string, string][])
              : []),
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
        filterSelect(
          "状态筛选",
          filter.status,
          (v) => setFilterField("status", v),
          [
            ["", "全部状态"],
            ["active", "订阅中"],
            ["paused", "已暂停"],
            ["ended", "已结束"],
          ],
        ),
        (filter.agent || filter.type || filter.status) &&
          h(
            "button",
            {
              onClick: () => {
                setFilter({ agent: "", status: "", type: "" });
                setCursorStack([]);
                setCursor(null);
              },
            },
            "清除筛选",
          ),
        h(
          "button",
          {
            onClick: () => void (lockConflict ? retryRuntime() : refresh()),
            disabled: loading || busy || retryingLock,
          },
          retryingLock ? "正在重试…" : loading ? "加载中…" : "刷新",
        ),
        h(
          "button",
          {
            onClick: () => {
              if (
                window.confirm(
                  "删除所有创建超过 7 天的订阅数据（含关联通知与消息）？此操作不可恢复。",
                )
              )
                void cleanupOld();
            },
            disabled: loading || busy,
            title: "删除创建超过 7 天的订阅及其关联通知与消息",
          },
          "清理 7 天前",
        ),
      ),
      !loading && !error && !items.length
        ? h(
            "div",
            { className: "empty" },
            h("strong", null, "暂无订阅"),
            h(
              "p",
              { className: "muted" },
              "点击「新建订阅」开始关注一个外部会话。",
            ),
          )
        : h(
            "div",
            { className: "table-wrap" },
            h(
              "table",
              null,
              h(
                "thead",
                null,
                h(
                  "tr",
                  null,
                  ...[
                    "外部会话",
                    "Agent / 类型",
                    "订阅状态",
                    "频率",
                    "开始时间",
                    "有效期",
                    "最近检查",
                    "会话消息",
                    "操作",
                  ].map((t) => h("th", { key: t, scope: "col" }, t)),
                ),
              ),
              h("tbody", null, ...items.map(renderRow)),
            ),
          ),
      h(
        "p",
        { className: "muted small" },
        "订阅状态、任务执行结果和通知投递结果分别记录；检查失败不代表任务失败。",
      ),
      h(
        "p",
        { className: "muted small" },
        "暂停接收 Agent 消息只暂停这个外部会话的主动通知投递：已记录事件会保留，历史订阅检查继续进行；恢复后继续接收。",
      ),
      (cursor || cursorStack.length > 0 || next) &&
        h(
          "div",
          { className: "row", style: { marginTop: 14 } },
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
      `系统提示 · ${summary}。固定 24 小时截止不顺延，不会触发额外检查；可在「任务跟踪」或右侧点击恢复。`,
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
            label: () => "任务跟踪",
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
