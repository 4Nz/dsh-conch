import type { RelayProgressMonitor } from "./progress-monitor.js";
import type { BridgeService } from "../bridge.js";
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
import type { DoubaoMode } from "../../adapters/doubao/config.js";
import type { CleanupSettingsStore } from "../cleanup-settings.js";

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
  "agent_aliases_save",
  "relay_records",
  "relay_check_progress",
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
  "setup_doubao_mode",
  "setup_doubao_cli_install",
  "setup_doubao_cli_install_status",
  "setup_doubao_cli_login",
  "setup_workbuddy",
  "runtime_retry",
  "list",
  "session_subscriptions",
  "pause_session_subscriptions",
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
  "cleanup_settings",
  "cleanup_settings_save",
] as const;

export type Endpoint = (typeof endpoints)[number];

// 含 HTTP 内部专用只读/接力新建接口（不向 Web RPC 暴露，由 message-http 调用）。
export type RelayEndpoint = Endpoint | "message_progress" | "start_visible_session";

export interface RelayServiceOptions {
  progressMonitor?: RelayProgressMonitor;
  teamRelay?: TeamRelayService;
  agentAliases?: AgentAliasStore;
  bridge?: BridgeService;
  observeTitle?: (agent: Agent, external: string, title: string | null) => void;
  store: RelayStore;
  adapters: AdapterRegistry;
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
  // 静默向接收会话写入系统提示上下文（走 agent.inject，不唤醒模型）。
  injectSystemNotice?: (sessionId: string, text: string) => Promise<boolean>;
  // 前置安装接入：按 Agent 安装、自检、卸载与连通测试。
  setup?: SetupService;
  // 历史数据清理设置，存放在插件数据目录的独立配置文件中。
  cleanupSettings?: CleanupSettingsStore;
  // 当前豆包激活模式（web / cli），默认 web。
  doubaoMode?: () => DoubaoMode;
  // 插件数据目录（用于只读聚合 background-jobs 接力记录）。
  dataDir?: string;
  // 同会话并发发送时的最长排队等待时长（毫秒，默认 12000）。
  sendLockWaitMs?: number;
}

export interface RelayContext extends RelayServiceOptions {
  agent: (value: unknown) => Agent;
  sending: Set<string>;
  sendLocks: Map<string, Promise<void>>;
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
