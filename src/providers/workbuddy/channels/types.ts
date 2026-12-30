import type {
  WorkBuddyChannelDiscovery,
  WorkBuddyChannelKind,
  WorkBuddyConnectionTestResult,
  WorkBuddyMessage,
} from "../types.js";

export interface WorkBuddyChannelSendResult {
  message_id: string;
  chat_id: string | null;
  created_at_ms: number;
}

export interface WorkBuddyChannelTransport {
  readonly kind: WorkBuddyChannelKind;
  readonly label: string;
  discover(options?: { fresh?: boolean }): Promise<WorkBuddyChannelDiscovery>;
  sendMessage(
    input: { content: string; requestId: string },
    options?: { signal?: AbortSignal },
  ): Promise<WorkBuddyChannelSendResult>;
  listMessages(
    query?: {
      afterMessageId?: string | null;
      afterTimestampMs?: number | null;
      limit?: number;
      chatId?: string | null;
    },
    options?: { signal?: AbortSignal },
  ): Promise<WorkBuddyMessage[]>;
  testConnection(options?: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    signal?: AbortSignal;
  }): Promise<WorkBuddyConnectionTestResult>;
}
