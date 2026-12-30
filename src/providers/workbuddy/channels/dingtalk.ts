import {
  WorkBuddyApiError,
  type WorkBuddyChannelDiscovery,
  type WorkBuddyConnectionTestResult,
} from "../types.js";
import type { WorkBuddyChannelTransport } from "./types.js";

/**
 * 钉钉远程通道占位扩展点：保留与飞书一致的通道契约，后续按 dws 单聊路径接入即可。
 */
export function createDingTalkWorkBuddyChannelPlaceholder(
  now: () => number = Date.now,
): WorkBuddyChannelTransport {
  const unavailableDiscovery = (): WorkBuddyChannelDiscovery => ({
    channel: "dingtalk",
    channel_label: "钉钉",
    ready: false,
    state: "channel_not_configured",
    message: "钉钉远程通道暂未接入，当前请优先使用飞书远程通道",
    workbuddy_channel: {
      found: false,
      enabled: false,
      connection_mode: null,
      app_id: null,
    },
    cli_tool: {
      name: "dws",
      installed: false,
      command: null,
      logged_in: false,
      token_status: null,
      app_id: null,
      user_name: null,
      login_command: "dws auth login",
    },
    target: {
      bot_name: null,
      bot_open_id: null,
      chat_id: null,
    },
    checked_at: now(),
  });

  return {
    kind: "dingtalk",
    label: "钉钉",
    async discover() {
      return unavailableDiscovery();
    },
    async sendMessage() {
      throw new WorkBuddyApiError("not_configured", "钉钉远程通道暂未接入");
    },
    async listMessages() {
      throw new WorkBuddyApiError("not_configured", "钉钉远程通道暂未接入");
    },
    async testConnection(): Promise<WorkBuddyConnectionTestResult> {
      return {
        ok: false,
        mode: "remote-channel",
        channel: "dingtalk",
        duration_ms: 0,
        message: "钉钉远程通道暂未接入，当前请优先使用飞书远程通道",
        checked_at: now(),
      };
    },
  };
}
