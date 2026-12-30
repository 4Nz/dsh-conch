import type { AgentAliasStore } from "../agent-aliases.js";
import type { AgySandboxItem } from "../agy-sandbox.js";
import type { DoubaoAccessView } from "../team-relay/types.js";
import type { NotifySkillEntry } from "../notify-skill-registry.js";
import type { CodexInstaller, Ps1Probe } from "../codex-cli-setup.js";
import type { Agent } from "../../storage/types.js";
import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import type {
  DoubaoCliPermissionMode,
  DoubaoMode,
  DoubaoModeStore,
} from "../../adapters/doubao/config.js";
import type {
  ChannelCredentialService,
  NotificationCredentialService,
} from "../credentials.js";
import type {
  ClaudeChannelService,
  ListClaudeAgents,
} from "../claude-channel.js";
import type { AgyBridgeService } from "../agy-bridge.js";
import type {
  WorkBuddyAccessService,
  WorkBuddyAccessState,
  WorkBuddyChannelKind,
  WorkBuddyMode,
  WorkBuddyStatusView,
} from "../../providers/workbuddy/index.js";

export type WorkBuddySetupAction =
  | "status"
  | "set_mode"
  | "discover"
  | "test_connection"
  | "save_config"
  | "reset_config"
  | "auth_start"
  | "auth_complete"
  | "auth_cancel"
  | "check"
  | "disconnect";

export const NOTIFICATION_SKILL = "dsh-notify";

// 规则、shell 函数的格式版本；内容变化时加一，已安装的旧版本会被识别为 outdated。
export const SETUP_VERSION = 3;

export const CREATOR_SKILL = "create-agent-notify";
export const CREATOR_FILES = [
  "SKILL.md",
  "references/contract.md",
  "scripts/install.mjs",
  "scripts/register.mjs",
];

export const ALL_AGENTS: readonly Agent[] = ["claude", "codex", "agy", "hermes", "grok"];

export const CONFIGURED_ITEM_KEYS = new Set([
  "skill",
  CREATOR_SKILL,
  "mcp",
  "credential",
  "rule",
  "claude_md",
  "shell",
  "agy_sidecar",
  "agy_credential",
]);

export type ItemStatus =
  | "ok"
  | "missing"
  | "outdated"
  | "conflict"
  | "unavailable";

export interface SetupItem {
  key: string;
  status: ItemStatus;
  action?: "skipped" | "installed" | "updated" | "removed" | "none";
  message: string;
  backup?: string;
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
  mode: DoubaoMode;
  cli_model: string | null;
  cli_permission_mode: DoubaoCliPermissionMode;
  configured: boolean;
  auth: DoubaoAccessView;
  cli?: SetupDoubaoCliStatus;
  installed_on: Agent[];
}

export interface SetupWorkBuddyOverview {
  mode: WorkBuddyMode;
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

export interface SetupVersionState {
  last_seen_version: string | null;
  previous_version: string | null;
  dismissed_version: string | null;
  last_synced_version: string | null;
  last_checked_at: number | null;
}

export type ProbeState =
  | { status: "idle" }
  | { status: "waiting"; started_at: number; instructions: string[] }
  | { status: "acked"; started_at: number; finished_at: number; message: string }
  | { status: "failed"; started_at: number; finished_at: number; message: string };

export interface SetupServiceOptions {
  run: ClaudeRunner;
  channel: Pick<ClaudeChannelService, "registrations" | "probe">;
  listAgents: ListClaudeAgents;
  channelCredentials: Pick<ChannelCredentialService, "reset" | "verify">;
  notificationCredentials: Pick<NotificationCredentialService, "ensure" | "status">;
  codexRunner: ClaudeRunner;
  codexInstaller?: CodexInstaller;
  allowStandardNpmFallback?: boolean;
  onCodexPrefix?: (prefix: string) => void;
  probePowerShell?: Ps1Probe;
  agyRunner?: ClaudeRunner;
  hermesRunner?: ClaudeRunner;
  grokRunner?: ClaudeRunner;
  doubaoCliRunner?: ClaudeRunner;
  doubaoModeStore?: DoubaoModeStore;
  launchDoubaoCliLogin?: () => Promise<SetupDoubaoCliLoginResult>;
  agyBridge?: Pick<AgyBridgeService, "registrations">;
  agyBridgeCredentials?: Pick<ChannelCredentialService, "reset" | "verify">;
  pushServerStatus?: () => {
    listening: boolean;
    host: string;
    port: number;
    error: string | null;
  };
  doubaoStatus?: () => DoubaoAccessView;
  workbuddyAccess?: WorkBuddyAccessService;
  supportedNotifyAgents?: () => readonly string[];
  agentAliases?: Pick<AgentAliasStore, "read" | "file">;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
  nodePath?: string;
  channelEntry?: string;
  agySidecarEntry?: string;
  skillsDir?: string;
  stateFile?: string;
  pluginVersion?: string;
  now?: () => number;
  // 检测命令、退出码和原始输出写入插件日志；不记录凭证与会话正文。
  log?: (text: string) => void;
}
