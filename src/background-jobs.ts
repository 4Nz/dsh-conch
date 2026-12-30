import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join, sep } from "node:path";
import { field } from "./relay-source.js";

type Metadata = Record<string, unknown>;
export interface BackgroundJob {
  directory: string;
  agent: string;
  name: string;
  revision: string;
  state: Metadata;
  requestId: string | null;
  traceId: string | null;
  parentId: string | null;
  readable: boolean;
  terminal: boolean;
  lastActivity: number | null;
  fileMtime: number | null;
  activityAt: number | null;
}

export const CLI_JOB_STALE_MS = 2 * 60_000;
export const DESKTOP_JOB_STALE_MS = 24 * 60 * 60_000;
export const STALE_RECORD_GRACE_MS = 7 * 86_400_000;
export const MAX_JOB_CACHE_ENTRIES = 500;
export const JOB_CACHE_TTL_MS = 10 * 60_000;

const terminalStates = new Set(["completed", "failed", "needs_attention"]);
const activeStates = new Set(["running", "starting", "prepared"]);

interface CacheEntry {
  job: BackgroundJob;
  root: string;
  seenAt: number;
}

// 按目录版本缓存元数据摘要（限制总量与跨目录生命周期），避免轮询重复读盘与内存无限增长。
const cache = new Map<string, CacheEntry>();

export function clearBackgroundJobCache(): void {
  cache.clear();
}

export function getBackgroundJobCacheSize(): number {
  return cache.size;
}

function inspectDirectoryFiles(directory: string): {
  revision: string;
  fileMtime: number | null;
} {
  let latestMtime: number | null = null;
  const parts = ["state.json", "request.json"].map((file) => {
    const info = statSync(join(directory, file), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!info) return "-";
    const mtimeMs = Math.floor(Number(info.mtimeNs) / 1_000_000);
    if (Number.isSafeInteger(mtimeMs) && mtimeMs >= 0) {
      latestMtime = latestMtime === null ? mtimeMs : Math.max(latestMtime, mtimeMs);
    }
    return [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  });
  if (latestMtime === null) {
    const dirInfo = statSync(directory, { bigint: true, throwIfNoEntry: false });
    if (dirInfo) {
      const mtimeMs = Math.floor(Number(dirInfo.mtimeNs) / 1_000_000);
      if (Number.isSafeInteger(mtimeMs) && mtimeMs >= 0) latestMtime = mtimeMs;
    }
  }
  return { revision: parts.join("/"), fileMtime: latestMtime };
}

export function jobRevision(directory: string) {
  return inspectDirectoryFiles(directory).revision;
}

function readObject(path: string): Metadata | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function readJob(
  directory: string,
  agent: string,
  name: string,
  revision: string,
  fileMtime: number | null,
): BackgroundJob {
  const state = readObject(join(directory, "state.json"));
  const request = readObject(join(directory, "request.json"));
  const consistent = request?.agent === agent && (!state?.request_id || request.request_id === state.request_id);
  const meta = consistent ? request : null;
  const origin = (state?.source ?? meta?.source) as Metadata | undefined;
  const source = { agent: origin?.agent, session_id: origin?.session_id, trace_title: origin?.trace_title };
  const times = [state?.finished_at, state?.updated_at].filter((x): x is number =>
    typeof x === "number" && Number.isSafeInteger(x) && x >= 0);
  const created = state?.created_at ?? meta?.created_at;
  const hasUpdate = times.length > 0;
  if (typeof created === "number" && Number.isSafeInteger(created) && created >= 0) times.push(created);
  const lastActivity = times.length ? Math.max(...times) : null;
  return {
    directory, agent, name, revision, readable: !!state,
    requestId: field(state?.request_id ?? meta?.request_id),
    traceId: field(origin?.trace_id, 128), parentId: field(origin?.parent_request_id),
    terminal: hasUpdate && typeof state?.status === "string" && terminalStates.has(state.status)
      && (state.agent == null || state.agent === agent)
      && (consistent || !existsSync(join(directory, "request.json"))),
    lastActivity,
    fileMtime,
    activityAt: lastActivity ?? fileMtime,
    state: {
      source, status: state?.status, session_id: state?.session_id ?? meta?.session_id,
      mode: state?.mode, visibility: state?.visibility, cli_command: state?.cli_command,
      error: state?.error, result: typeof state?.result === "string" ? state.result.slice(0, 1024) : null,
      title: state?.title || meta?.title, cwd: state?.cwd ?? meta?.cwd,
      created_at: created,
    },
  };
}

export function resolveJobStatus(
  job: BackgroundJob,
  now = Date.now(),
): { status: string; stale: boolean; error: string | null } {
  const rawStatus = field(job.state.status) ?? "unknown";
  const existingError =
    typeof job.state.error === "string" && job.state.error.trim()
      ? job.state.error.trim()
      : null;
  if (activeStates.has(rawStatus)) {
    const isDesktop =
      job.state.mode === "desktop" || job.state.visibility === "desktop";
    const threshold = isDesktop ? DESKTOP_JOB_STALE_MS : CLI_JOB_STALE_MS;
    const reference = job.activityAt;
    if (reference === null || now - reference > threshold) {
      return {
        status: "unknown",
        stale: true,
        error:
          existingError ??
          (isDesktop
            ? "桌面任务长时间未更新状态，当前状态未知，请核对目标会话"
            : "后台执行进程心跳已过期，当前状态未知，请核对目标会话"),
      };
    }
  }
  return { status: rawStatus, stale: false, error: existingError };
}

export function isJobExpired(
  job: BackgroundJob,
  cutoff: number,
  staleCutoff = cutoff - STALE_RECORD_GRACE_MS,
): boolean {
  if (job.terminal && job.lastActivity !== null) {
    return job.lastActivity <= cutoff;
  }
  return job.activityAt !== null && job.activityAt <= staleCutoff;
}

export function updateDesktopJobState(
  job: BackgroundJob,
  update: {
    status: "completed" | "failed";
    session_id?: string | null;
    result?: string | null;
    result_truncated?: boolean;
    error?: string | null;
    now?: number;
  },
): boolean {
  const isDesktop =
    job.state.mode === "desktop" || job.state.visibility === "desktop";
  if (!isDesktop || !job.readable) return false;
  try {
    if (jobRevision(job.directory) !== job.revision) return false;
    const statePath = join(job.directory, "state.json");
    const current = readObject(statePath);
    if (!current) return false;
    const now = update.now ?? Date.now();
    const next: Metadata = {
      ...current,
      mode: "desktop",
      visibility: "desktop",
      status: update.status,
      session_id:
        update.session_id !== undefined
          ? update.session_id
          : current.session_id ?? null,
      updated_at: now,
      finished_at:
        typeof current.finished_at === "number" &&
        Number.isSafeInteger(current.finished_at)
          ? current.finished_at
          : now,
      result:
        update.result !== undefined ? update.result : current.result ?? null,
      result_truncated:
        update.result_truncated !== undefined
          ? update.result_truncated
          : current.result_truncated === true,
      error:
        update.error !== undefined ? update.error : current.error ?? null,
    };
    const temporary = `${statePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
      renameSync(temporary, statePath);
    } finally {
      rmSync(temporary, { force: true });
    }
    cache.delete(job.directory);
    return true;
  } catch {
    return false;
  }
}

function pruneCache(root: string, seen: Set<string>, now: number) {
  const prefix = root.endsWith(sep) ? root : root + sep;
  for (const [dir, entry] of cache) {
    if (entry.root === root || dir.startsWith(prefix)) {
      if (!seen.has(dir)) cache.delete(dir);
    } else if (now - entry.seenAt > JOB_CACHE_TTL_MS) {
      cache.delete(dir);
    }
  }
  while (cache.size > MAX_JOB_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

// 只读列表可跳过临时不可访问的目录，清理遇到扫描错误则停止，避免遗漏保护关系。
export function readBackgroundJobs(dataDir: string, strict = false): BackgroundJob[] {
  function entries(path: string) {
    try { return readdirSync(path, { withFileTypes: true }); }
    catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }
  const root = join(dataDir, "background-jobs");
  const now = Date.now();
  const jobs: BackgroundJob[] = [];
  const seen = new Set<string>();
  for (const agent of entries(root)) {
    if (!agent.isDirectory()) continue;
    const parent = join(root, agent.name);
    for (const entry of entries(parent)) {
      if (!entry.isDirectory()) continue;
      const dir = join(parent, entry.name);
      seen.add(dir);
      let stats: { revision: string; fileMtime: number | null };
      try { stats = inspectDirectoryFiles(dir); }
      catch (error) {
        if (strict) throw error;
        continue;
      }
      const previous = cache.get(dir);
      const job = previous?.job.revision === stats.revision
        ? previous.job
        : readJob(dir, agent.name, entry.name, stats.revision, stats.fileMtime);
      cache.delete(dir);
      cache.set(dir, { job, root, seenAt: now });
      jobs.push(job);
    }
  }
  pruneCache(root, seen, now);
  return jobs;
}

export function removeExpiredJobs(
  dataDir: string,
  cutoff: number,
  expired: BackgroundJob[],
  staleCutoff = cutoff - STALE_RECORD_GRACE_MS,
) {
  let removed = 0;
  for (const job of expired) {
    try {
      // 只删除扫描以来未被离线进程更新过的已过期目录（含超过陈旧宽限期的未决/损坏目录）。
      if (
        !isJobExpired(job, cutoff, staleCutoff) ||
        jobRevision(job.directory) !== job.revision
      ) {
        continue;
      }
      rmSync(job.directory, { recursive: true, force: true });
      cache.delete(job.directory);
      removed++;
    } catch { /* 下轮重试 */ }
  }
  const launchesRoot = join(dataDir, "visible-launches");
  if (existsSync(launchesRoot)) {
    for (const entry of readdirSync(launchesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const launchDir = join(launchesRoot, entry.name);
      try {
        const launchFile = join(launchDir, "launch.json");
        const record = JSON.parse(readFileSync(launchFile, "utf8")) as {
          status?: unknown;
        };
        const info = statSync(launchFile);
        const expiredLaunch =
          record.status === "opened"
            ? info.mtimeMs <= cutoff
            : info.mtimeMs <= staleCutoff;
        if (expiredLaunch) {
          rmSync(launchDir, { recursive: true, force: true });
          removed++;
        }
      } catch {
        try {
          const info = statSync(launchDir);
          if (info.mtimeMs <= staleCutoff) {
            rmSync(launchDir, { recursive: true, force: true });
            removed++;
          }
        } catch {
          /* 保留无法确认状态的目录。 */
        }
      }
    }
  }
  return removed;
}
