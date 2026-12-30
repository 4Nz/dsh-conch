import type { RelayStore } from "../storage/index.js";
import { readBackgroundJobs, removeExpiredJobs } from "../background-jobs.js";
import { planRelayCleanup, type StaleExpiredSummary } from "../storage/relay-retention.js";
import type { CleanupSettings } from "./cleanup-settings.js";

export interface CleanupOptions {
  store: Pick<RelayStore, "cleanupHistory">;
  dataDir?: string;
  now?: () => number;
  intervalMs?: number;
  retentionDays?: number;
  settings?: () => Pick<CleanupSettings, "auto_cleanup" | "relay_retention_days">;
  onResult?: (result: ReturnType<RelayStore["cleanupHistory"]>) => void;
  onStaleExpired?: (summary: StaleExpiredSummary) => void;
  onError?: (error: unknown) => void;
}

export function cleanupBackgroundRecords(dataDir: string, cutoff: number): number {
  const { expiredJobs, staleCutoff } = planRelayCleanup(cutoff, readBackgroundJobs(dataDir, true));
  return removeExpiredJobs(dataDir, cutoff, expiredJobs, staleCutoff);
}

// 启动时清理一次，之后每天一次。清理是幂等的，进程内定时器即可，重启后重新开始计时。
export function startHistoryCleanup({
  store,
  dataDir,
  now = Date.now,
  intervalMs = 86_400_000,
  retentionDays = 30,
  settings,
  onResult,
  onStaleExpired,
  onError,
}: CleanupOptions): () => void {
  const run = () => {
    try {
      const configured = settings?.();
      if (configured && !configured.auto_cleanup) return;
      const configuredRetentionDays = configured?.relay_retention_days ?? retentionDays;
      const current = now();
      const result = store.cleanupHistory({
        now: current, retention_days: configuredRetentionDays,
        ...(onStaleExpired && { onStaleExpired }),
        ...(dataDir && {
          onExpiredJobs(jobs) {
            try {
              removeExpiredJobs(dataDir, current - configuredRetentionDays * 86_400_000, jobs);
            } catch (error) {
              onError?.(error);
            }
          },
        }),
      });
      onResult?.(result);
    } catch (error) {
      onError?.(error);
    }
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
