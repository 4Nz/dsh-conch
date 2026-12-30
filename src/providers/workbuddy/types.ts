export const DEFAULT_WORKBUDDY_API_BASE_URL = "https://open.workbuddy.cn";
export const DEFAULT_WORKBUDDY_REDIRECT_URI = "http://127.0.0.1:18765/workbuddy/callback";
export const WORKBUDDY_OAUTH_SCOPES = [
  "user.localassistant.readable",
  "user.localassistant.invokable",
] as const;
export const WORKBUDDY_OAUTH_SCOPE = WORKBUDDY_OAUTH_SCOPES.join(" ");

export type WorkBuddyMode = "remote-channel" | "openapi";

export type WorkBuddyChannelKind = "feishu" | "dingtalk";

export type WorkBuddyRemoteDiscoveryState =
  | "channel_not_configured"
  | "cli_missing"
  | "cli_not_logged_in"
  | "app_mismatch"
  | "chat_not_found"
  | "ready";

export interface WorkBuddyChannelDiscovery {
  channel: WorkBuddyChannelKind;
  channel_label: string;
  ready: boolean;
  state: WorkBuddyRemoteDiscoveryState;
  message: string;
  workbuddy_channel: {
    found: boolean;
    enabled: boolean;
    connection_mode: string | null;
    app_id: string | null;
  };
  cli_tool: {
    name: string;
    installed: boolean;
    command: string | null;
    logged_in: boolean;
    token_status: string | null;
    app_id: string | null;
    user_name: string | null;
    login_command: string;
  };
  target: {
    bot_name: string | null;
    bot_open_id: string | null;
    chat_id: string | null;
  };
  checked_at: number;
}

export interface WorkBuddyConnectionTestResult {
  ok: boolean;
  mode: WorkBuddyMode;
  channel?: WorkBuddyChannelKind | null;
  duration_ms: number;
  reply_preview?: string | null;
  message: string;
  checked_at: number;
}

export type WorkBuddyAccessState =
  | "unconfigured"
  | "unauthorized"
  | "authorizing"
  | "authorized"
  | "expired"
  | "offline"
  | "unavailable";

export interface WorkBuddyAppConfig {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  api_base_url: string;
}

export interface WorkBuddyTokenSet {
  access_token: string;
  refresh_token: string | null;
  expires_at: number;
  scope: string;
  open_id: string | null;
  token_type: string;
  updated_at: number;
}

export interface WorkBuddyCredentialsSnapshot {
  format: 1;
  app: WorkBuddyAppConfig | null;
  tokens: WorkBuddyTokenSet | null;
  updated_at: number;
}

export interface WorkBuddyConfigInput {
  client_id: string;
  client_secret?: string;
  redirect_uri: string;
  api_base_url?: string;
}

export interface WorkBuddySafeConfig {
  configured: boolean;
  client_id: string;
  has_client_secret: boolean;
  redirect_uri: string;
  api_base_url: string;
}

export interface WorkBuddyStatusView {
  mode: WorkBuddyMode;
  state: WorkBuddyAccessState;
  message: string;
  config: WorkBuddySafeConfig;
  scope: string | null;
  open_id: string | null;
  expires_at: number | null;
  has_refresh_token: boolean;
  online: boolean | null;
  authorize_url: string | null;
  callback_listening: boolean;
  checked_at: number | null;
  remote: WorkBuddyChannelDiscovery | null;
  last_test: WorkBuddyConnectionTestResult | null;
}

export interface WorkBuddyContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  content?: string;
  [key: string]: unknown;
}

export interface WorkBuddyMessage {
  message_id: string;
  role: "user" | "assistant" | string;
  content: WorkBuddyContentBlock[];
  text: string;
  thinking: string | null;
  msg_type: string;
  created_at: string | null;
  created_at_ms: number | null;
  attachments: unknown[];
  metadata: Record<string, unknown>;
  is_permission_request: boolean;
  is_completed: boolean;
}

export interface WorkBuddyOnlineResult {
  online: boolean;
  request_id: string | null;
}

export interface WorkBuddySendMessageResult {
  message_id: string;
  request_id: string | null;
}

export interface WorkBuddyListMessagesResult {
  messages: WorkBuddyMessage[];
  request_id: string | null;
}

export type WorkBuddyErrorCode =
  | "not_configured"
  | "unauthorized"
  | "expired"
  | "forbidden"
  | "offline"
  | "rate_limited"
  | "timeout"
  | "network"
  | "server_error"
  | "invalid_response";

export class WorkBuddyApiError extends Error {
  readonly code: WorkBuddyErrorCode;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;

  constructor(
    code: WorkBuddyErrorCode,
    message: string,
    options?: { httpStatus?: number; retryAfterMs?: number },
  ) {
    super(message);
    this.name = "WorkBuddyApiError";
    this.code = code;
    this.httpStatus = options?.httpStatus;
    this.retryAfterMs = options?.retryAfterMs;
  }
}
