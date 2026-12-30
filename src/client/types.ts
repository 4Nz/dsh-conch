import type {
  AdapterCapabilities,
  SessionInfo,
  Snapshot,
} from "../adapters/types.js";
import type {
  Agent,
  Notification,
  PageCursor,
  Subscription,
} from "../storage/types.js";

import type { DoubaoAccessView } from "../services/team-relay/types.js";
import type {
  DoubaoCliPermissionMode,
  DoubaoMode,
  DoubaoModeConfig,
  DoubaoModePatch,
} from "../adapters/doubao/mode-types.js";
import type {
  WorkBuddyAccessState,
  WorkBuddyChannelDiscovery,
  WorkBuddyChannelKind,
  WorkBuddyConfigInput,
  WorkBuddyConnectionTestResult,
  WorkBuddyMode,
  WorkBuddySafeConfig,
  WorkBuddyStatusView,
} from "../providers/workbuddy/types.js";

export type {
  AdapterCapabilities,
  Agent,
  DoubaoAccessView,
  DoubaoCliPermissionMode,
  DoubaoMode,
  DoubaoModeConfig,
  DoubaoModePatch,
  PageCursor,
  SessionInfo,
  Snapshot,
  WorkBuddyAccessState,
  WorkBuddyChannelDiscovery,
  WorkBuddyChannelKind,
  WorkBuddyConfigInput,
  WorkBuddyConnectionTestResult,
  WorkBuddyMode,
  WorkBuddySafeConfig,
  WorkBuddyStatusView,
};

export interface BridgeBatch {
  watch_context: string | null;
  recovery_schedule_id: string | null;
  suspended_state: string | null;
  dsh_session_id: string | null;
  id: string;
  bridge_id: string;
  subscription_id: string | null;
  version: number;
  state: string;
  attempts: number;
  retry_at: number | null;
  created_at: number;
  error: string | null;
}

export interface NotifySkillEntry {
  name: string;
  label: string;
  target_agent: string;
  files: string[];
  available: boolean;
  reason: string | null;
}

export type SetupItemStatus =
  | "ok"
  | "missing"
  | "outdated"
  | "conflict"
  | "unavailable";

export interface SetupItem {
  key: string;
  status: SetupItemStatus;
  action?: "skipped" | "installed" | "updated" | "removed" | "none";
  message: string;
  backup?: string;
}

export interface AgySandboxItem extends SetupItem {
  path: string;
  revision?: string;
}

export interface SetupDoubaoCliStatus {
  installed: boolean;
  version: string | null;
  command: string | null;
  state: "not_installed" | "signed_out" | "expired" | "connected" | "unavailable";
  user_id: string | null;
  device_id: string | null;
  message: string;
  install_command: string;
  login_command: string;
  skills_dir: string;
}

export interface SetupDoubaoCliLoginResult {
  launched: boolean;
  command: string;
  message: string;
}

export interface SetupReport {
  agent: Agent;
  overall: "ok" | "changed" | "needs_action" | "unavailable";
  version: string | null;
  items: SetupItem[];
  agy_sandbox?: AgySandboxItem;
  doubao_auth?: DoubaoAccessView;
  doubao_cli?: SetupDoubaoCliStatus;
  workbuddy_auth?: WorkBuddyStatusView;
  workbuddy_skills_dir?: string;
  optional_skills?: NotifySkillEntry[];
  installed_optional_skills?: string[];
  sessions?: { online: number; need_restart: string[] };
  next_steps: string[];
}

export interface SetupAgentOverview {
  agent: Agent;
  configured: boolean;
  detected?: boolean;
  detected_reason?: string;
  overall: SetupReport["overall"];
  version: string | null;
  installed_optional_skills: string[];
  outdated: SetupItem[];
  missing: SetupItem[];
  conflict: SetupItem[];
  updated_items: string[];
  next_steps: string[];
}

export interface SetupDoubaoOverview {
  mode?: DoubaoMode;
  cli_model?: string | null;
  cli_permission_mode?: DoubaoCliPermissionMode;
  configured: boolean;
  auth: DoubaoAccessView;
  cli?: SetupDoubaoCliStatus;
  installed_on: Agent[];
}

export interface SetupWorkBuddyOverview {
  mode?: WorkBuddyMode;
  channel?: WorkBuddyChannelKind | null;
  configured: boolean;
  state: WorkBuddyAccessState;
  message: string;
  online: boolean | null;
  installed_on: Agent[];
  skills_dir?: string;
  core_skills_installed?: boolean;
  installed_skills?: string[];
}

export interface DetectedAgentStatus {
  installed: boolean;
  reason: string;
}

export interface SetupOverview {
  plugin_version: string;
  previous_version: string | null;
  upgraded: boolean;
  dismissed: boolean;
  first_time: boolean;
  auto_synced_count: number;
  needs_attention: boolean;
  show_banner: boolean;
  checked_at: number;
  agents: SetupAgentOverview[];
  doubao?: SetupDoubaoOverview;
  workbuddy?: SetupWorkBuddyOverview;
  detected_agents?: Record<string, DetectedAgentStatus>;
}

export type ProbeState =
  | { status: "idle" }
  | { status: "waiting"; started_at: number; instructions: string[] }
  | { status: "acked"; started_at: number; finished_at: number; message: string }
  | { status: "failed"; started_at: number; finished_at: number; message: string };

export type RelayCall = <T = any>(
  endpoint: string,
  payload?: unknown,
) => Promise<T>;

export interface AgentCapabilityItem {
  agent: string;
  capabilities: Partial<AdapterCapabilities>;
}

export interface DshSessionOption {
  id: string;
  title: string;
}

export interface SubscriptionView extends Subscription {
  kind?: "subscription";
  muted: boolean;
  pending_events: number;
  decision_batch: BridgeBatch | null;
  notification?: Notification | null;
}

export interface RouteView {
  id: string;
  kind: "route";
  agent: string;
  external_session_id: string;
  dsh_session_id: string | null;
  muted: boolean;
  subscription: SubscriptionView | null;
  pending_events: number;
  decision_batch: BridgeBatch | null;
}

export type PanelTarget = SubscriptionView | RouteView;

export interface SnapshotState {
  agent: string;
  external_session_id: string;
  value: Snapshot;
}

export interface SubscribePayload {
  type?: "poll" | "push";
  agent: string;
  external_session_id: string;
  dsh_session_id?: string;
  topic?: string;
  max_consecutive_failures?: number;
}

export interface ConflictState {
  current: SubscriptionView;
  payload: SubscribePayload;
  paused?: boolean;
}

export interface BridgeEventItem {
  id: string;
  seq?: number;
  sequence?: number;
  kind: string;
  body: string;
  created_at?: number;
}

export interface RecoveredBatch {
  status: string;
  batch_id?: string;
  decision_version?: number;
  events?: BridgeEventItem[];
  topic?: string | null;
  [key: string]: unknown;
}

export function isLockConflictError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "runtime_lock_conflict"
  );
}

export function hasCapability(
  capabilities: readonly AgentCapabilityItem[],
  agent: string,
  key: keyof AdapterCapabilities,
): boolean {
  return (
    capabilities.find((item) => item.agent === agent)?.capabilities?.[key] ===
    true
  );
}

export function canSendToTarget(
  capabilities: readonly AgentCapabilityItem[],
  snapshot: SnapshotState | null,
  sub: Pick<PanelTarget, "agent" | "external_session_id">,
): boolean {
  if (!hasCapability(capabilities, sub.agent, "sendMessage")) return false;
  if (
    sub.agent !== "codex" &&
    sub.agent !== "agy" &&
    sub.agent !== "hermes" &&
    sub.agent !== "grok" &&
    sub.agent !== "workbuddy"
  )
    return true;
  return (
    snapshot?.agent === sub.agent &&
    snapshot?.external_session_id === sub.external_session_id &&
    snapshot.value.send_allowed === true
  );
}

export function sendDisabledReason(
  snapshot: SnapshotState | null,
  sub: Pick<PanelTarget, "agent" | "external_session_id">,
): string {
  if (
    sub.agent !== "codex" &&
    sub.agent !== "agy" &&
    sub.agent !== "hermes" &&
    sub.agent !== "grok" &&
    sub.agent !== "workbuddy"
  )
    return "该 Agent 不支持发送消息或能力尚未加载";
  return snapshot?.external_session_id === sub.external_session_id
    ? snapshot.value.send_reason || "请查阅最新状态后发送"
    : "请先查阅会话，核对是否支持发送";
}

export function isTargetDetected(
  overview: SetupOverview | null,
  targetAgent: string,
): boolean {
  if (!overview) return false;
  const detected = overview.detected_agents?.[targetAgent];
  if (detected) return detected.installed;
  if (targetAgent === "doubao") return overview.doubao?.configured === true;
  if (targetAgent === "workbuddy") return overview.workbuddy?.configured === true;
  const agentRow = overview.agents?.find((a) => a.agent === targetAgent);
  return Boolean(agentRow && (agentRow.detected || agentRow.configured));
}

export function recommendOptionalSkills(
  currentAgent: string,
  catalog: readonly NotifySkillEntry[],
  installed: readonly string[],
  overview: SetupOverview | null,
): string[] {
  const chosen = new Set<string>();
  for (const name of installed) {
    if (catalog.length === 0 || catalog.some((entry) => entry.name === name)) {
      chosen.add(name);
    }
  }
  if (overview) {
    for (const entry of catalog) {
      if (!entry.available) continue;
      // 支持跨本 Agent 其他会话通知（豆包与 WorkBuddy 为独立/开放平台接收方，不在本机接入页签中）。
      if (
        (entry.target_agent === "doubao" && currentAgent === "doubao") ||
        (entry.target_agent === "workbuddy" && currentAgent === "workbuddy")
      )
        continue;
      if (isTargetDetected(overview, entry.target_agent)) {
        chosen.add(entry.name);
      }
    }
  }
  if (catalog.length === 0) return [...chosen];
  return catalog
    .filter((entry) => chosen.has(entry.name))
    .map((entry) => entry.name);
}

export function pickPreferredInstallAgent(
  overview: SetupOverview | null,
  preferred?: string,
): string {
  if (preferred) return preferred;
  const needAttention = overview?.agents?.find(
    (a) =>
      a.configured &&
      (a.outdated.length > 0 ||
        a.missing.length > 0 ||
        a.conflict.length > 0 ||
        a.overall === "unavailable"),
  )?.agent;
  if (needAttention) return needAttention;
  if (overview?.doubao?.auth.state === "expired") return "doubao";
  if (overview?.workbuddy?.state === "expired") return "workbuddy";
  return (
    overview?.agents?.find((a) => a.detected || a.configured)?.agent ?? "claude"
  );
}

export function summarizeSetupAgent(a: SetupAgentOverview): {
  parts: string[];
  tone: "error" | "warn" | "muted";
} {
  const parts: string[] = [];
  if (a.updated_items?.length) parts.push(`已自动更新 ${a.updated_items.length} 项`);
  if (a.outdated?.length) parts.push(`${a.outdated.length} 项待更新`);
  if (a.missing?.length) parts.push(`${a.missing.length} 项待补齐`);
  if (a.conflict?.length)
    parts.push(`${a.conflict.length} 项有人工改动冲突（未自动覆盖）`);
  if (!parts.length)
    parts.push(a.overall === "unavailable" ? "环境不可用" : "全部就绪");
  const tone =
    a.conflict?.length || a.overall === "unavailable"
      ? "error"
      : a.outdated?.length || a.missing?.length
        ? "warn"
        : "muted";
  return { parts, tone };
}
