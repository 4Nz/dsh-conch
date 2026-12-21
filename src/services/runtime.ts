import type { RelayStore } from "../storage/index.js";
import type { SubscriptionService } from "./subscriptions.js";
import type { NotificationService } from "./notifications.js";
export function startRelayRuntime({
  store,
  subscriptions,
  notifications,
  onError,
  intervalMs = 30000,
  fastIntervalMs = 2500,
  beforeClose = async () => {},
}: {
  store: Pick<RelayStore, "recoverInterrupted" | "close" | "notifications">;
  subscriptions: Pick<SubscriptionService, "reconcile">;
  notifications: NotificationService;
  onError: (error: unknown) => void;
  intervalMs?: number;
  /** 存在待投递通知时的自适应短周期排空间隔，加快忙时会话空闲后的送达速度。 */
  fastIntervalMs?: number;
  beforeClose?: () => Promise<void>;
}) {
  let stopping = false;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastReconcileAt = 0;
  async function reconcile() {
    try {
      // 每轮对账前先到期扫描：收敛到达最长存活时间的 push 订阅，
      // 不依赖模型轮询或接收会话存在；暂停不突破最长存活上限。
      // 新关注期由统一桥梁对账；旧通知仅核对投递事实。
      lastReconcileAt = Date.now();
      const report = await subscriptions.reconcile();
      for (const error of report.errors) onError(error);
    } catch (error) {
      onError(error);
    }
  }
  const ready = (async () => {
    store.recoverInterrupted({ now: Date.now() });
    await reconcile();
  })();
  let first = true;
  function nextDelayMs() {
    if (
      fastIntervalMs > 0 &&
      fastIntervalMs < intervalMs &&
      notifications.hasPending?.() === true
    ) {
      return fastIntervalMs;
    }
    return intervalMs;
  }
  function drive() {
    if (stopping) return;
    running = ready
      .then(async () => {
        if (!first && Date.now() - lastReconcileAt >= intervalMs) {
          await reconcile();
        }
        first = false;
        await notifications.drain();
      })
      .catch(onError)
      .finally(() => {
        running = undefined;
        if (!stopping) {
          timer = setTimeout(drive, nextDelayMs());
          timer.unref();
        }
      });
  }
  drive();
  return {
    ready,
    async stop() {
      stopping = true;
      clearTimeout(timer);
      await beforeClose();
      await running;
      store.close();
    },
  };
}
