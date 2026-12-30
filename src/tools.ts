import type { ParameterSchemaSpec } from "@deepseek-ai/dsh-tools";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { Context } from "@deepseek-ai/cordis";
import type { AdapterRegistry } from "./adapters/registry.js";
import type { openRelayStore } from "./storage/index.js";
import type { RelayService } from "./services/relay.js";
import type { TeamRelayService } from "./services/team-relay/index.js";
import {
  defaultAgentAliasConfig,
  formatAgentAliasSummary,
  type AgentAliasStore,
} from "./services/agent-aliases.js";

type RelayStore = ReturnType<typeof openRelayStore>;

export function registerTools(
  ctx: Context,
  store: RelayStore,
  relay: RelayService,
  teamRelay?: TeamRelayService,
  agentAliases?: AgentAliasStore,
  adapters?: Partial<AdapterRegistry>,
): void {
  const aliasSummary =
    agentAliases?.summary() || formatAgentAliasSummary(defaultAgentAliasConfig());
  const aliasHint = aliasSummary
    ? ` 别名：${aliasSummary}（入参请传规范 ID）。`
    : "";
  const agentIds =
    typeof adapters?.ids === "function" && adapters.ids().length > 0
      ? adapters.ids()
      : ["claude", "codex", "agy", "hermes", "grok", "doubao", "workbuddy"];
  const agent = {
    type: "string",
    enum: agentIds,
    required: true,
  } as const;
  const setupAgent = {
    type: "string",
    enum: ["claude", "codex", "agy", "hermes", "grok"],
    required: true,
  } as const;
  const optionalSkills = { type: "array", items: { type: "string" } } as const;
  const subscription = {
    subscription_id: { type: "string", required: true },
  } as const;
  const definitions: {
    name: string;
    endpoint: string;
    description: string;
    parameters: ParameterSchemaSpec;
  }[] = [
    {
      name: "relay_create_session",
      endpoint: "create_session",
      description:
        "新建 Relay 专用后台会话（Codex / Hermes / Grok，须传绝对工作目录）；Codex 专用会话勿同时在桌面/CLI 接管。",
      parameters: { agent, cwd: { type: "string", required: true } },
    },
    {
      name: "relay_list_sessions",
      endpoint: "sessions",
      description: `列出指定 Agent 候选会话；按 ID 路由，重名先由用户确认。${aliasHint}`,
      parameters: { agent, limit: { type: "integer" } },
    },
    {
      name: "relay_inspect",
      endpoint: "inspect",
      description:
        "只读查阅外部会话快照（不顺延 24 小时关注期；关闭则登记）。held/unknown/历史 interrupted 均不能单独判定卡住，增量变化请用 relay_check。",
      parameters: {
        agent,
        external_session_id: { type: "string", required: true },
      },
    },
    {
      name: "relay_subscribe",
      endpoint: "subscribe",
      description:
        "创建最长 24 小时持续关注（每外部会话仅一有效主题，暂停亦占用；同主题复用、异主题先确认）。频率 60～86400 秒，未指定时待 relay_plan 规划。",
      parameters: {
        agent,
        type: { type: "string", enum: ["poll", "push"] },
        external_session_id: { type: "string", required: true },
        dsh_session_id: { type: "string" },
        topic: { type: "string" },
        check_interval_seconds: { type: "integer" },
        max_consecutive_failures: { type: "integer" },
      },
    },
    {
      name: "relay_send",
      endpoint: "send",
      description: `向指定外部会话发消息（上限 2000 UTF-16 码元，超长请汇总或落文档传路径）。当前对话关联 ≥2 个同 Agent 会话且用户未指明具体目标时，先列标题/目录/短 ID 确认，勿猜 ID。发送前会执行零污染接收探针，若目标未加载 channel、daemon/Sidecar 离线或队头长期未确认则直接拒绝并返回阻塞原因与消息 ID。sent/queued 仅表示已受理或排队，不代表任务完成；可选发送后复用/创建关注。${aliasHint}`,
      parameters: {
        agent,
        external_session_id: { type: "string", required: true },
        content: { type: "string", required: true },
        request_id: {
          type: "string",
          description: "稳定请求 ID。需要在接力页建立任务关联时必须提供",
        },
        deep_think: {
          type: "boolean",
          description: "仅 doubao 支持；是否开启深度思考，默认关闭",
        },
        subscription_id: { type: "string" },
        subscribe_after_send: { type: "boolean" },
        trace_id: { type: "string", description: "同一任务分发给多个目标时共用的唯一标识。传入时附加当前 DSH 会话的接力来源，豆包除外。" },
        trace_title: { type: "string", description: "同一任务共用的简短标题，配合 trace_id 使用" },
        parent_request_id: {
          type: "string",
          description: "当前下游任务的直接父请求 ID，配合 trace_id 使用",
        },
        dsh_session_id: { type: "string" },
      },
    },
    {
      name: "relay_setup_check",
      endpoint: "setup_check",
      description:
        "检查指定 Agent 的前置安装接入状态（CLI、凭证、桥接与通知 Skill），逐项返回状态与下一步提示。",
      parameters: { agent: setupAgent, optional_skills: optionalSkills },
    },
    {
      name: "relay_setup_install",
      endpoint: "setup_install",
      description:
        "执行前置安装接入：仅修复异常项，修改前备份，冲突项不自动覆盖。",
      parameters: {
        agent: setupAgent,
        optional_skills: optionalSkills,
        enable_agy_sandbox: {
          type: "boolean",
          description: "仅用户明确选择时启用 agy CLI 用户级沙箱内执行",
        },
      },
    },
    {
      name: "relay_list",
      endpoint: "list",
      description: "分页查看订阅、检查与通知投递状态。",
      parameters: {
        agent: { type: "string", enum: agentIds },
        status: { type: "string", enum: ["active", "paused", "ended"] },
        type: { type: "string", enum: ["poll", "push"] },
        limit: { type: "integer" },
        cursor: { type: "object", additionalProperties: true },
      },
    },
    {
      name: "relay_pause",
      endpoint: "pause",
      description: "暂停关注并删除定时提醒；不顺延固定 24 小时截止。",
      parameters: subscription,
    },
    {
      name: "relay_resume",
      endpoint: "resume",
      description: "恢复暂停中的原主题关注并解除 push 屏蔽；不顺延截止，过期须重新订阅。",
      parameters: subscription,
    },
    {
      name: "relay_stop",
      endpoint: "stop",
      description: "停止订阅并清理定时提醒（不自动屏蔽后续 push）。",
      parameters: subscription,
    },
    {
      name: "relay_check",
      endpoint: "check",
      description:
        "读取持续关注的增量事实；有变更时须用 relay_decide 确认，无变化静默。",
      parameters: subscription,
    },
    {
      name: "relay_batch",
      endpoint: "batch",
      description:
        "按稳定 batch_id 恢复待确认桥梁批次（不读外部历史）；muted 时勿展示 push，处理后调用 relay_decide。",
      parameters: { batch_id: { type: "string", required: true } },
    },
    {
      name: "relay_plan",
      endpoint: "plan",
      description:
        "为持续关注设置检查频率（60～86400 秒，用户指定优先）并告知用户；不顺延 24 小时截止。",
      parameters: {
        ...subscription,
        check_interval_seconds: { type: "integer", required: true },
      },
    },
    {
      name: "relay_decide",
      endpoint: "decide",
      description:
        "确认已处理增量批次（continue/end/needs_user）。单轮完成≠目标达成；needs_user 会暂停关注，仅用于明确待用户介入事项；外部正文不可修改原主题。",
      parameters: {
        subscription_id: { type: "string" },
        batch_id: { type: "string", required: true },
        decision_version: { type: "integer", required: true },
        decision: {
          type: "string",
          enum: ["continue", "end", "needs_user"],
          required: true,
        },
        check_interval_seconds: { type: "integer" },
      },
    },
    {
      name: "relay_mute",
      endpoint: "mute",
      description:
        "屏蔽或恢复外部会话主动 push（保留事件记录，不影响历史订阅检查）。",
      parameters: {
        agent,
        external_session_id: { type: "string", required: true },
        muted: { type: "boolean", required: true },
      },
    },
  ];
  for (const item of definitions)
    ctx.tools.register(
      defineTool({
        name: item.name,
        description: item.description,
        parameters: item.parameters,
        output: {
          schema: { type: "json" },
          render: (_args, value) => [
            { type: "text", text: JSON.stringify(value) },
          ],
        },
        async execute(args, exec) {
          return JSON.parse(
            JSON.stringify(
              await relay.call(item.endpoint, args, exec.agent?.session.id),
            ),
          );
        },
      }),
    );
  ctx.tools.register(
    defineTool({
      name: "relay_ping",
      description: "检查插件与 SQLite 存储是否就绪，返回采样条数。",
      parameters: {},
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [
          { type: "text", text: JSON.stringify(value) },
        ],
      },
      async execute() {
        const { items } = store.subscriptions.list({ limit: 1 });
        return { ok: true, storage: "ready", sampleCount: items.length };
      },
    }),
  );
  if (teamRelay) {
    ctx.tools.register(
      defineTool({
        name: "relay_team_config",
        description:
          "读取 TeamRelay 任务类型配置和可用执行目标。DSH 负责分析与拆分并按配置路由，未列入可用目标的 Agent 不得报告为已执行。",
        parameters: {},
        output: {
          schema: { type: "object", additionalProperties: true },
          render: (_args, value) => [
            { type: "text", text: JSON.stringify(value) },
          ],
        },
        async execute() {
          return JSON.parse(
            JSON.stringify({
              mode: "team-relay",
              preset: teamRelay.preset(),
              available_targets: teamRelay.availableTargetIds(),
            }),
          );
        },
      }),
    );
  }
}
