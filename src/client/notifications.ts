import { createElement as h, useEffect, useState } from "react";
import { notifyText, type Rpc } from "./format.js";

// ---- 浏览器通知提醒（渠道抽象，后续可扩展 macOS / 飞书等） ----
interface NotifyChannel {
  available(): boolean;
  request(): Promise<boolean>;
  notify(title: string, body: string, open?: () => void): void;
}

const browserNotifyChannel: NotifyChannel = {
  available: () => typeof Notification !== "undefined",
  async request() {
    if (typeof Notification === "undefined") return false;
    if (Notification.permission === "granted") return true;
    if (Notification.permission === "denied") return false;
    try {
      return (await Notification.requestPermission()) === "granted";
    } catch {
      return false;
    }
  },
  notify(title: string, body: string, open?: () => void) {
    try {
      const notification = new Notification(title, { body });
      if (open) notification.onclick = () => open();
    } catch {
      /* 通知弹窗失败时静默，不影响事件投递 */
    }
  },
};

const NOTIFY_STORAGE_KEY = "dsh-agent-relay:notify:lastSeen";
const NOTIFY_POLL_INTERVAL_MS = 30_000;
const SETUP_POLL_INTERVAL_MS = 60_000;
export const SETUP_OVERVIEW_EVENT = "dsh-agent-relay:setup-updated";

function useSetupBadge(rpc: Rpc | undefined) {
  const [badge, setBadge] = useState<"none" | "info" | "attention" | "conflict">("none");
  useEffect(() => {
    if (!rpc || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    let stopped = false;
    async function check() {
      try {
        const result = await rpc!.call("/api", "agent-relay/setup_overview", {});
        if (stopped) return;
        if (!result.ok) {
          if (result.error?.code === "runtime_lock_conflict") setBadge("conflict");
          return;
        }
        if (!result.value) return;
        const overview = result.value as { needs_attention?: boolean; show_banner?: boolean };
        setBadge(overview.needs_attention ? "attention" : overview.show_banner ? "info" : "none");
      } catch {
        /* 状态不可用时静默，不干扰侧栏图标 */
      }
    }
    void check();
    const onUpdate = () => void check();
    window.addEventListener(SETUP_OVERVIEW_EVENT, onUpdate);
    const timer = setInterval(check, SETUP_POLL_INTERVAL_MS);
    return () => {
      stopped = true;
      window.removeEventListener(SETUP_OVERVIEW_EVENT, onUpdate);
      clearInterval(timer);
    };
  }, [rpc]);
  return badge;
}

// 常驻轮询：侧边栏图标挂载期间，定时拉取 notify_poll 的新增通知并弹浏览器通知。
function useNotifyPolling(
  rpc: Rpc | undefined,
  openSession?: (id: string) => void,
) {
  useEffect(() => {
    if (!rpc || !browserNotifyChannel.available()) return;
    const conn = rpc;
    let stopped = false;
    let polling = false;
    async function poll() {
      if (stopped || polling) return;
      polling = true;
      try {
        if (!(await browserNotifyChannel.request()) || stopped) return;
        const stored = localStorage.getItem(NOTIFY_STORAGE_KEY) ?? "0";
        let cursor: { created_at: number; id?: string };
        try {
          const parsed = JSON.parse(stored);
          cursor = typeof parsed === "number" ? { created_at: parsed } : parsed;
        } catch {
          cursor = { created_at: 0 };
        }
        if (!cursor || !Number.isFinite(cursor.created_at))
          cursor = { created_at: 0 };
        const initial = cursor.created_at === 0;
        while (!stopped) {
          const result = await conn.call("/api", "agent-relay/notify_poll", {
            after: cursor.created_at,
            ...(cursor.id ? { after_id: cursor.id } : {}),
            limit: 50,
          });
          if (
            stopped ||
            !result.ok ||
            !Array.isArray(result.value) ||
            !result.value.length
          )
            return;
          const items = result.value;
          if (!initial)
            for (const item of items) {
              if (item.delivery_status !== "muted")
                browserNotifyChannel.notify(
                  "海螺通知",
                  notifyText(item),
                  item.dsh_session_id && openSession
                    ? () => openSession(item.dsh_session_id)
                    : undefined,
                );
            }
          const last = items[items.length - 1];
          const next = last.cursor ?? { created_at: last.created_at, id: last.id };
          if (next.created_at === cursor.created_at && next.id === cursor.id)
            return;
          cursor = next;
          localStorage.setItem(NOTIFY_STORAGE_KEY, JSON.stringify(cursor));
          if (items.length < 50) return;
        }
      } catch {
        /* 下轮使用已持久化游标重试。 */
      } finally {
        polling = false;
      }
    }
    void poll();
    const timer = setInterval(poll, NOTIFY_POLL_INTERVAL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [rpc, openSession]);
}

// 常驻通知监听：挂载在 shell.overlay，不随侧栏图标 unpin/折叠而卸载。
export function NotifyWatcher({
  rpc,
  openSession,
}: {
  rpc: Rpc;
  openSession?: (id: string) => void;
}) {
  useNotifyPolling(rpc, openSession);
  return null;
}

export function ConchGlyph({ size = 16 }: { size?: number }) {
  return h(
    "svg",
    {
      viewBox: "0 0 16 16",
      width: String(size),
      height: String(size),
      fill: "none",
      stroke: "currentColor",
      strokeWidth: "1.4",
      strokeLinecap: "round",
      strokeLinejoin: "round",
      xmlns: "http://www.w3.org/2000/svg",
      "aria-hidden": "true",
      focusable: "false",
      style: {
        display: "block",
        overflow: "visible",
        transform: "scale(1.08)",
        transformOrigin: "center",
      },
    },
    // 扇贝占据左侧主体区域，声波独立外移到右上方，保持清晰间距。
    h(
      "g",
      null,
      h(
        "g",
        { transform: "rotate(45 8 8)" },
        h("path", {
          d: "M3.05 11.8 1.35 10.15 C.95 9.25 1.2 7.85 2.4 7.55 C1.8 6.2 2.95 4.85 4.25 5.25 " +
            "C4.55 4.3 5.6 4.15 6.2 5.15 C7.3 4.85 8.25 6 7.75 7.3 " +
            "C8.85 7.55 9.2 8.9 8.35 9.9 L6 12 6.25 12.4 H2.8 Z",
          fill: "currentColor",
          fillOpacity: "0.2",
        }),
        h("path", { d: "M3.35 6.15 Q3.65 7.55 4.35 9.95" }),
        h("path", { d: "M5.9 5.55 Q5.7 7.25 5.15 10.35" }),
      ),
      h(
        "g",
        { transform: "rotate(-45 8 8)" },
        h("path", { d: "M14.05 6.4 a2.8 2.8 0 0 1 0 3.2" }),
        h("path", { d: "M15.75 4.85 a5.25 5.25 0 0 1 0 6.3" }),
      ),
    ),
  );
}

export function AgentRelayIcon({
  rpc,
  size,
}: {
  rpc: Rpc;
  size?: number;
  active?: boolean;
  openSession?: (id: string) => void;
}) {
  const iconSize =
    typeof size === "number" && Number.isFinite(size) && size > 0 ? size : 16;
  const slotSize = Math.max(iconSize, 20);
  const setupBadge = useSetupBadge(rpc);
  const title =
    setupBadge === "conflict"
      ? "Conch 海螺（检测到另一个 DSH 实例正在运行，请先关闭后重试）"
      : setupBadge === "attention"
        ? "Conch 海螺（前置接入有待处理或冲突项）"
        : setupBadge === "info"
          ? "Conch 海螺（有版本更新或接入引导）"
          : "Conch 海螺";
  return h(
    "span",
    {
      "data-dsh-plugin": "@nz_in_dva/dsh-conch",
      "data-dsh-part": "sidebar-icon",
      "aria-label": title,
      title,
      style: {
        position: "relative",
        display: "inline-flex",
        width: `${slotSize}px`,
        height: `${slotSize}px`,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        alignSelf: "center",
        lineHeight: "0",
        verticalAlign: "middle",
      },
    },
    setupBadge !== "none" &&
      h("span", {
        "data-dsh-part": "setup-badge",
        style: {
          position: "absolute",
          top: "-3px",
          right: "-2px",
          boxShadow: "0 0 0 1px var(--dsw-alias-bg-base,Canvas)",
          width: "6px",
          height: "6px",
          borderRadius: "50%",
          backgroundColor:
            setupBadge === "conflict" || setupBadge === "attention"
              ? "var(--dsw-alias-state-warn-label,#e8a838)"
              : "var(--dsw-alias-state-business-primary,#3b82f6)",
        },
      }),
    ConchGlyph({ size: slotSize }),
  );
}
