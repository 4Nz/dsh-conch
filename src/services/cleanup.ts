import type { RelayStore } from "../storage/index.js";
import { readBackgroundJobs, removeExpiredJobs } from "../background-jobs.js";
import { planRelayCleanup } from "../storage/relay-retention.js";

export interface CleanupOptions {
  store: Pick<RelayStore, "cleanupHistory">;
  dataDir?: string;
  now?: () => number;
  intervalMs?: number;
  retentionDays?: number;
  onResult?: (result: ReturnType<RelayStore["cleanupHistory"]>) => void;
  onError?: (error: unknown) => void;
}

export function cleanupBackgroundRecords(dataDir: string, cutoff: number): number {
  const { expiredJobs } = planRelayCleanup(cutoff, readBackgroundJobs(dataDir, true));
  return removeExpiredJobs(dataDir, cutoff, expiredJobs);
}

// 启动时清理一次，之后每天一次。清理是幂等的，进程内定时器即可，重启后重新开始计时。
export function startHistoryCleanup({
  store,
  dataDir,
  now = Date.now,
  intervalMs = 86_400_000,
  retentionDays = 30,
  onResult,
  onError,
}: CleanupOptions): () => void {
  const run = () => {
    try {
      const current = now();
      const result = store.cleanupHistory({
        now: current, retention_days: retentionDays,
        ...(dataDir && {
          onExpiredJobs(jobs) {
            try {
              removeExpiredJobs(dataDir, current - retentionDays * 86_400_000, jobs);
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
