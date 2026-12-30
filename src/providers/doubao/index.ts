import { statSync } from "node:fs";
import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import { parseDoubaoJsonResult } from "../../adapters/doubao/cli-runner.js";
import type { DoubaoModeStore } from "../../adapters/doubao/config.js";
import type {
  ProviderCapabilities,
  ProviderExecutor,
  ProviderTaskInput,
  ProviderTaskResult,
} from "../types.js";
import { DoubaoTransportError } from "./transport.js";

export interface DoubaoTurnAck {
  conversation_id: string | null;
  section_id: string | null;
  question_id: string | null;
}

export interface DoubaoTurnMeta {
  conversation_id: string | null;
  section_id: string | null;
  question_id: string | null;
  reply_message_id: string | null;
  message_index: number | null;
}

export interface DoubaoTransportInput {
  prompt: string;
  model_item_key: string;
  thinking: boolean;
  tools: [];
  conversation_id?: string | null;
  last_section_id?: string | null;
  last_message_index?: number | null;
  signal?: AbortSignal;
  onAck?: (ack: DoubaoTurnAck) => void;
  onMeta?: (meta: DoubaoTurnMeta) => void;
}

export interface DoubaoTransportResponse {
  output: string | null;
  external_ref?: string | null;
}

export interface DoubaoTransport {
  chat(input: DoubaoTransportInput): Promise<DoubaoTransportResponse>;
  streamChat?(input: DoubaoTransportInput): AsyncIterable<unknown>;
}

function isExistingDir(path?: string): path is string {
  if (!path) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function createDoubaoProvider({
  transport,
  model_item_key = "0",
  modeStore,
  cliRunner,
  cliTimeoutMs = 300_000,
}: {
  transport: DoubaoTransport;
  model_item_key?: string;
  modeStore?: DoubaoModeStore;
  cliRunner?: ClaudeRunner;
  cliTimeoutMs?: number;
}): ProviderExecutor {
  const capabilities: ProviderCapabilities = {
    execute: true,
    streaming: typeof transport.streamChat === "function",
    cancel: false,
    quota: false,
  };

  async function executeCli(input: ProviderTaskInput): Promise<ProviderTaskResult> {
    if (!cliRunner) {
      return {
        status: "failed",
        error: "豆包本地 CLI 执行器未就绪，请检查本地 doubao CLI 安装状态",
      };
    }
    const cfg = modeStore?.read();
    const args: string[] = [];
    const cwd = input.cwd?.trim();
    if (cwd) args.push("-C", cwd);
    if (cfg?.cli_model) args.push("--model", cfg.cli_model);
    args.push("--permission-mode", cfg?.cli_permission_mode ?? "ask_always");
    args.push("-p", "-", "--output-format", "json");
    let result;
    try {
      result = await cliRunner(args, {
        cwd: isExistingDir(cwd) ? cwd : undefined,
        input: input.prompt,
        timeoutMs: cliTimeoutMs,
      });
    } catch {
      return {
        status: "unknown",
        error: "豆包 CLI 启动或执行中断，请核对豆包对话列表，不要自动重发",
      };
    }
    const parsed = parseDoubaoJsonResult(result);
    if (parsed.ok) {
      return {
        status: "completed",
        output: parsed.reply,
        external_ref: parsed.session_id ?? parsed.message_id ?? null,
      };
    }
    if (parsed.error_kind === "timeout") {
      return {
        status: "unknown",
        error: parsed.error_message ?? "豆包 CLI 执行超时，结果未确认，请勿自动重发",
      };
    }
    return {
      status: "failed",
      error: parsed.error_message ?? "豆包 CLI 执行失败",
    };
  }

  return {
    id: "doubao",
    capabilities: () => ({ ...capabilities }),
    async execute(input: ProviderTaskInput): Promise<ProviderTaskResult> {
      if (modeStore?.mode() === "cli") {
        return executeCli(input);
      }
      try {
        const result = await transport.chat({
          prompt: input.prompt,
          model_item_key,
          thinking: false,
          tools: [],
        });
        return {
          status: "completed",
          output: result.output,
          external_ref: result.external_ref ?? null,
        };
      } catch (error) {
        return error instanceof DoubaoTransportError
          ? { status: error.status, error: error.message }
          : { status: "unknown", error: "豆包发送结果未知，请勿自动重发" };
      }
    },
  };
}
