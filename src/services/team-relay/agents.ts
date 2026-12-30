import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import type { CodexClient } from "../../adapters/codex/rpc.js";
import type { DoubaoMode } from "../../adapters/doubao/config.js";

import type { TeamAgentView, DoubaoAccessView } from "./types.js";
export type { TeamAgentView } from "./types.js";

export const teamAgentIds = ["dsh", "codex", "claude", "doubao", "workbuddy"] as const;

// 只读检查：不创建会话、不启动模型推理、不调用通知安装或 channel 配置。
export function createTeamAgentInspector({
  runClaude,
  connectCodex,
  doubaoStatus,
  doubaoMode,
  inspectDoubaoCli,
}: {
  runClaude: ClaudeRunner;
  connectCodex: () => Promise<CodexClient>;
  doubaoStatus?: () => DoubaoAccessView;
  doubaoMode?: () => DoubaoMode;
  inspectDoubaoCli?: () => Promise<DoubaoAccessView>;
}): () => Promise<TeamAgentView[]> {
  return async () => {
    const [codex, claude, doubaoView] = await Promise.all([
      (async (): Promise<TeamAgentView> => {
        const base = { id: "codex", label: "Codex", selectable: true };
        try {
          const client = await connectCodex();
          client.close();
          return { ...base, status: "connected", message: "本机服务已连接，复用 Codex 现有配置。登录与任务权限将在执行时核验。" };
        } catch {
          return { ...base, status: "unavailable", message: "本机 Codex 服务未连接。请启动本地 Codex 服务后重新检测；macOS 无需单独安装 CLI。" };
        }
      })(),
      (async (): Promise<TeamAgentView> => {
        const base = { id: "claude", label: "Claude", selectable: true };
        try {
          const result = await runClaude(["--version"], { timeoutMs: 5000 });
          if (result.code !== 0 || result.timedOut) throw new Error();
          return { ...base, status: "detected", message: "已检测到 Claude Code，复用本机登录与权限配置。新建专用任务无需 channel；登录状态将在执行时核验。" };
        } catch {
          return { ...base, status: "unavailable", message: "未能运行本机 Claude Code。请确认已安装，且 DSH 能找到 claude 命令。" };
        }
      })(),
      (async (): Promise<TeamAgentView> => {
        if (doubaoMode?.() === "cli" && inspectDoubaoCli) {
          try {
            const view = await inspectDoubaoCli();
            return {
              id: "doubao",
              label: "豆包（本地 CLI）",
              selectable: true,
              status: view.state,
              message: view.message,
            };
          } catch {
            return {
              id: "doubao",
              label: "豆包（本地 CLI）",
              selectable: true,
              status: "unavailable",
              message: "豆包 CLI 状态检测失败，请在前置安装中核对。",
            };
          }
        }
        if (doubaoStatus) {
          const view = doubaoStatus();
          return {
            id: "doubao",
            label: "豆包",
            selectable: true,
            status: view.state,
            message: view.message,
          };
        }
        return {
          id: "doubao",
          label: "豆包",
          selectable: false,
          status: "not_integrated",
          message: "豆包内置接入服务未就绪。",
        };
      })(),
    ]);
    return [
      { id: "dsh", label: "DSH", selectable: true, status: "builtin", message: "使用当前 DSH 配置，无需额外接入。分析、规划和汇总始终由 DSH 负责。" },
      codex,
      claude,
      doubaoView,
      {
        id: "workbuddy",
        label: "WorkBuddy",
        selectable: false,
        status: "unsupported",
        message: "WorkBuddy 本地助理为单一共享会话且执行权限较高，暂不纳入 TeamRelay 并发多任务；日常接力请在「Conch 海螺 → 配置 → WorkBuddy」配置 OAuth 接入。",
      },
    ];
  };
}
