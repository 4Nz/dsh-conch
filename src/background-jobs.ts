import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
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
}

const terminalStates = new Set(["completed", "failed", "needs_attention"]);
// 每个数据目录只保留最近一次扫描中仍存在的条目，不缓存请求正文。
const cache = new Map<string, BackgroundJob>();

export function jobRevision(directory: string) {
  return ["state.json", "request.json"].map(file => {
    const info = statSync(join(directory, file), { bigint: true, throwIfNoEntry: false });
    return info ? [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":") : "-";
  }).join("/");
}

function readObject(path: string): Metadata | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function readJob(directory: string, agent: string, name: string, revision: string): BackgroundJob {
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
  return {
    directory, agent, name, revision, readable: !!state,
    requestId: field(state?.request_id ?? meta?.request_id),
    traceId: field(origin?.trace_id, 128), parentId: field(origin?.parent_request_id),
    terminal: hasUpdate && typeof state?.status === "string" && terminalStates.has(state.status)
      && (state.agent == null || state.agent === agent)
      && (consistent || !existsSync(join(directory, "request.json"))),
    lastActivity: times.length ? Math.max(...times) : null,
    state: {
      source, status: state?.status, session_id: state?.session_id ?? meta?.session_id,
      mode: state?.mode, visibility: state?.visibility, cli_command: state?.cli_command,
      error: state?.error, result: typeof state?.result === "string" ? state.result.slice(0, 16000) : null,
      title: state?.title || meta?.title, cwd: state?.cwd ?? meta?.cwd,
      created_at: created,
    },
  };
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
  const jobs: BackgroundJob[] = [];
  const seen = new Set<string>();
  for (const agent of entries(root)) {
    if (!agent.isDirectory()) continue;
    const parent = join(root, agent.name);
    for (const entry of entries(parent)) {
      if (!entry.isDirectory()) continue;
      const dir = join(parent, entry.name);
      seen.add(dir);
      let revision: string;
      try { revision = jobRevision(dir); }
      catch (error) {
        if (strict) throw error;
        continue;
      }
      const previous = cache.get(dir);
      const job = previous?.revision === revision
        ? previous : readJob(dir, agent.name, entry.name, revision);
      if (job.terminal) cache.set(dir, job);
      else cache.delete(dir);
      jobs.push(job);
    }
  }
  for (const dir of cache.keys()) {
    if (dir.startsWith(join(root, "/")) && !seen.has(dir)) cache.delete(dir);
  }
  return jobs;
}

export function removeExpiredJobs(dataDir: string, cutoff: number, expired: BackgroundJob[]) {
  let removed = 0;
  for (const job of expired) {
    try {
      // 只删除扫描以来未被离线进程更新过的终态目录。
      if (!job.terminal || job.lastActivity === null || job.lastActivity > cutoff ||
          jobRevision(job.directory) !== job.revision) continue;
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
        const record = JSON.parse(readFileSync(join(launchDir, "launch.json"), "utf8")) as {
          status?: unknown;
        };
        if (record.status !== "opened") continue;
        const info = statSync(join(launchDir, "launch.json"));
        if (info.mtimeMs <= cutoff) {
          rmSync(launchDir, { recursive: true, force: true });
          removed++;
        }
      } catch {
        /* 保留未知状态目录。 */
      }
    }
  }
  return removed;
}

