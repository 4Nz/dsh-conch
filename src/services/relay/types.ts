import type { BridgeService, AdapterResolver } from "../bridge/index.js";
import type { TeamRelayService } from "../team-relay/index.js";
import type { AdapterRegistry } from "../../adapters/registry.js";
import type { RelayStore, Agent } from "../../storage/index.js";
import type { SubscriptionService } from "../subscriptions.js";
import type { CheckService } from "../checks.js";
import type { NotificationService } from "../notifications.js";
import type { SetupService } from "../setup.js";
import type { ReceiveSessionContext } from "../receive-session.js";
import type { DshSessionStatus } from "../dsh-sessions.js";
import type { AgentAliasStore } from "../agent-aliases.js";

export interface DshSessionOption {
  id: string;
  title: string;
}

export type RelayResponse =
  | { ok: true; value: unknown }
  | { ok: false; error: { code: string; message: string } };

export const endpoints = [
  "team_settings",
  "team_settings_save",
  "team_agents",
  "team_doubao",
  "routes",
  "batch",
  "events",
  "current",
  "plan",
  "decide",
  "mute",
  "agents",
  "agent_aliases",
  "sessions",
  "resolve_session",
  "create_session",
  "inspect",
  "dsh_sessions",
  "dsh_session_status",
  "subscribe",
  "send",
  "messages",
  "message_status",
  "update",
  "setup_check",
  "setup_install",
  "setup_uninstall",
  "setup_probe_start",
  "setup_probe_status",
  "setup_overview",
  "setup_sync",
  "setup_dismiss_notice",
  "runtime_retry",
  "list",
  "notify_poll",
  "unread",
  "mark_read",
  "get",
  "pause",
  "resume",
  "stop",
  "check",
  "delete_subscription",
  "cleanup_subscriptions",
  "remote_devices",
  "remote_probe",
  "remote_config",
  "remote_access_status",
  "remote_access_toggle",
  "remote_pair_code",
  "remote_pair_approve",
  "remote_pair_reject",
  "remote_grant_update",
  "remote_grant_revoke",
  "remote_audit",
] as const;

export type Endpoint = (typeof endpoints)[number];

// 含 HTTP 内部专用只读/接力新建接口（不向 Web RPC 暴露，由 message-http 调用）。
export type RelayEndpoint = Endpoint | "message_progress" | "start_visible_session";

export interface RelayServiceOptions {
  teamRelay?: TeamRelayService;
  agentAliases?: AgentAliasStore;
  bridge?: BridgeService;
  observeTitle?: (agent: Agent, external: string, title: string | null, deviceId?: string) => void;
  store: RelayStore;
  adapters: AdapterRegistry;
  resolveAdapter?: AdapterResolver;
  remoteManager?: {
    listDevices(): unknown;
    probe(args: Record<string, unknown>): Promise<unknown>;
    configure(args: Record<string, unknown>): Promise<unknown>;
    accessStatus(): unknown;
    toggleAccess(args: Record<string, unknown>): Promise<unknown>;
    generatePairingCode(args: Record<string, unknown>): unknown;
    approvePairing(args: Record<string, unknown>): Promise<unknown>;
    rejectPairing(args: Record<string, unknown>): unknown;
    updateGrant(args: Record<string, unknown>): unknown;
    revokeGrant(args: Record<string, unknown>): Promise<unknown>;
    listAudit(args: Record<string, unknown>): unknown;
    reconcileRemoteMessageStatus?(
      deviceId: string,
      requestId: string,
      createdAt: number,
    ): Promise<{
      found: boolean;
      status?: string;
      external_ref?: string | null;
      error?: string | null;
      acked_at?: number | null;
      ack_summary?: string | null;
      outside_replay_window?: boolean;
    } | null>;
  };
  subscriptions: SubscriptionService;
  checks: CheckService;
  notifications: NotificationService;
  listDshSessions: () => Promise<DshSessionOption[]>;
  // 验证接收会话存在且未归档，不读取标题/正文；归档抛明确错误，查询失败不当作不存在。
  hasDshSession?: (id: string) => Promise<boolean>;
  dshSessionStatus?: (id: string) => Promise<DshSessionStatus>;
  createDshSession?: (context: ReceiveSessionContext) => Promise<string>;
  // 消息进入 channel 队列后触发一次推送检查。
  onQueued?: () => Promise<void>;
  // 前置安装接入：按 Agent 安装、自检、卸载与连通测试。
  setup?: SetupService;
}

export interface RelayContext extends RelayServiceOptions {
  agent: (value: unknown) => Agent;
  deviceId: (value: unknown) => string;
  getAdapter: AdapterResolver;
  sending: Set<string>;
}

// Handler 返回普通值即视作 { ok: true, value }，或通过 fail() 返回显式业务错误。
export class RelayFailure {
  constructor(
    readonly code: string,
    readonly message: string,
  ) {}
}

export function fail(code: string, message: string): RelayFailure {
  return new RelayFailure(code, message);
}

export type EndpointHandler = (
  args: Record<string, unknown>,
  currentSession?: string,
) => unknown | Promise<unknown>;
