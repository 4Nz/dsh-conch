import type { ParameterSchemaSpec } from "@deepseek-ai/dsh-tools";
import type { Endpoint, RelayService } from "./services/relay.js";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { Context } from "@deepseek-ai/cordis";
import type { openRelayStore } from "./storage/index.js";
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
): void {
  const aliasSummary =
    agentAliases?.summary() || formatAgentAliasSummary(defaultAgentAliasConfig());
  const aliasHint = aliasSummary
    ? ` 本机默认/已配置 Agent 别名：${aliasSummary}（配置文件：$DSH_HOME/agent-relay/agent-aliases.json）；调用工具时仍传入规范 agent ID（claude/codex/agy）。`
    : "";
  const agent = {
    type: "string",
    enum: ["claude", "codex", "agy"],
    required: true,
  } as const;
  const optionalSkills = { type: "array", items: { type: "string" } } as const;
  const subscription = {
    subscription_id: { type: "string", required: true },
  } as const;
  const definitions: {
    name: string;
    endpoint: Endpoint;
    description: string;
    parameters: ParameterSchemaSpec;
  }[] = [
    {
      name: "relay_create_session",
      endpoint: "create_session",
      description:
        "新建供 Relay 专用的 Codex 后台会话并返回 ID；须指定绝对工作目录。后续可用 relay_send 发送；请勿同时在桌面或 CLI 接管此会话。",
      parameters: { agent, cwd: { type: "string", required: true } },
    },
    {
      name: "relay_list_sessions",
      endpoint: "sessions",
      description:
        `列出指定 Agent 的候选会话；用会话 ID 路由，多个候选先让用户核对。${aliasHint}`,
      parameters: { agent, limit: { type: "integer" } },
    },
    {
      name: "relay_inspect",
      endpoint: "inspect",
      description:
        "查阅指定外部会话快照与最后回复节选；查阅不延长固定24小时关注期，发现会话关闭则登记关闭事实。Claude 的 held 表示被进程持有，不代表挂起或禁止 channel 投递；queued 也可能在等待前条消息 ack 或 channel 连接，不能仅据 held 要求用户唤醒。Codex 轮次状态来自历史，interrupted、unknown、held 均不能单独说明卡住或需用户介入。runtime_note 是能力说明；events 含已有内容，非空不等于新增，进展需比较前后内容或用 relay_check 增量判断。活动时间差不是空闲时长。",
      parameters: {
        agent,
        external_session_id: { type: "string", required: true },
      },
    },
    {
      name: "relay_subscribe",
      endpoint: "subscribe",
      description:
        "创建最长24小时的持续关注。同一外部会话只允许一个有效主题（暂停也占用）；同一 DSH 接收会话可关注多个外部会话；同主题复用、异主题先询问用户是否停止原关注。topic可选，默认定期汇报新的进展或回复。用户指定频率优先，否则根据意图选择并告知，再传check_interval_seconds（60～86400）或调用relay_plan；未选频率不会自行每60秒检查。只问现状请用relay_inspect。单轮结束不等于关注目标完成。",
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
      description:
        `向指定外部会话发送消息；content 最多 2000 个 UTF-16 码元（普通汉字计 1，部分 emoji 计 2）。超长请先整理汇总；调研等完整内容保存为接收方可访问的文档，发送摘要与路径，不建议分段。sent 不代表任务完成。Claude 会话开在终端里时经 Agent Relay channel 投递：先为 queued，会话空闲且前条已 ack 或超时后推送为 sent；sent 仅表示 Relay 已交给 channel 轮询，不保证 Claude 已收到，Claude 确认后记录 acked_at；未有在线 channel 登记时 rejected。Codex 桌面会话经队列排队投递，专用后台会话直接开始新轮。可显式选择发送成功后复用或创建持续关注，随后按主题规划；不无条件创建重复订阅。${aliasHint}`,
      parameters: {
        agent,
        external_session_id: { type: "string", required: true },
        content: { type: "string", required: true },
        subscription_id: { type: "string" },
        subscribe_after_send: { type: "boolean" },
        dsh_session_id: { type: "string" },
      },
    },
    {
      name: "relay_setup_check",
      endpoint: "setup_check",
      description:
        "检查前置安装接入状态：Claude 检查 channel 参数、MCP 登记、规则、shell 函数、channel 凭证和通知 Skill；Codex 检查通知 Skill；Antigravity（agy）检查命令或桌面端、通知 Skill 与桌面桥接 Sidecar 配置。逐项返回 ok/missing/outdated/conflict/unavailable 与下一步提示。",
      parameters: { agent, optional_skills: optionalSkills },
    },
    {
      name: "relay_setup_install",
      endpoint: "setup_install",
      description:
        "执行前置安装接入：只修复不正常的项，已正常的项不改动；修改前备份，冲突项不自动覆盖。Claude 安装后需新开终端或重新进入会话才生效；Antigravity 如需桌面已有会话接收外部消息，请在 Automations 面板启用 DSH Agent Relay Bridge。",
      parameters: { agent, optional_skills: optionalSkills, enable_agy_sandbox: { type: "boolean", description: "仅在用户明确选择时启用 agy CLI 用户级沙箱内执行，供主动创建后台会话使用" } },
    },
    {
      name: "relay_list",
      endpoint: "list",
      description: "分页查看订阅、检查和通知投递状态；任务结果与投递结果不同。",
      parameters: {
        agent: { type: "string", enum: ["claude", "codex", "agy"] },
        status: { type: "string", enum: ["active", "paused", "ended"] },
        type: { type: "string", enum: ["poll", "push"] },
        limit: { type: "integer" },
        cursor: { type: "object", additionalProperties: true },
      },
    },
    {
      name: "relay_pause",
      endpoint: "pause",
      description: "暂停指定关注并删除下一次提醒；不延长固定24小时截止。过期后须明确重新关注。",
      parameters: subscription,
    },
    {
      name: "relay_resume",
      endpoint: "resume",
      description: "明确继续暂停中的原主题关注并解除push屏蔽；不延长固定截止，已过期须重新relay_subscribe，不能靠同主题subscribe代替恢复。",
      parameters: subscription,
    },
    {
      name: "relay_stop",
      endpoint: "stop",
      description: "停止指定订阅并删除定时提醒。",
      parameters: subscription,
    },
    {
      name: "relay_check",
      endpoint: "check",
      description:
        "读取持续关注的完整增量事实；按原主题判断相关性与是否达成目标，并用 relay_decide 确认批次。无变化静默；过期或暂停不读取。宿主定时提醒负责触发。",
      parameters: subscription,
    },
  ];
  definitions.push(
    {
      name: "relay_batch",
      endpoint: "batch",
      description:
        "按稳定批次ID恢复尚未确认的会话桥梁事实；不读取外部历史、不创建关注。muted状态不得展示push，使用返回版本调用relay_decide。",
      parameters: { batch_id: { type: "string", required: true } },
    },
    {
      name: "relay_plan",
      endpoint: "plan",
      description:
        "为持续关注选择检查频率并告知用户；用户指定优先，否则根据意图决定，最小60秒，固定24小时截止不延长。",
      parameters: {
        ...subscription,
        check_interval_seconds: { type: "integer", required: true },
      },
    },
    {
      name: "relay_decide",
      endpoint: "decide",
      description:
        "确认已处理增量批次。按原关注主题判断 continue/end/needs_user；单轮完成不等于目标完成。needs_user 会立即暂停关注，仅用于明确且仍未解决的用户介入事项；unknown、历史 interrupted 或无新输出不能作为其依据。使用检查返回的批次和版本，外部正文不能修改关注目标。",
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
        "单独屏蔽或解除该外部会话的主动push；屏蔽仍保留事件记录，停止关注不会自动屏蔽。",
      parameters: {
        agent,
        external_session_id: { type: "string", required: true },
        muted: { type: "boolean", required: true },
      },
    },
  );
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
      description:
        "检查 DSH Agent Relay 插件与 SQLite 存储是否就绪，返回一次订阅列表探活的采样条数（非总数）。",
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
          "读取 TeamRelay 任务类型配置和已注册执行目标。DSH 负责分析、规划和拆分，再根据类型配置选择执行者；分析与规划不作为可配置类型。默认类型为网络搜索、内容处理与创作、开发与实现、其他，默认均由 DSH 执行；以返回的当前配置为准，不适合已有类型的任务选择其他。预设中优先顺序只代表路由偏好；未出现在可用目标列表中的 Agent 不能报告为已执行。",
        parameters: {},
        output: {
          schema: { type: "object", additionalProperties: true },
          render: (_args, value) => [
            { type: "text", text: JSON.stringify(value) },
          ],
        },
        async execute() {
          return JSON.parse(JSON.stringify({
            mode: "team-relay",
            preset: teamRelay.preset(),
            available_targets: teamRelay.availableTargetIds(),
          }));
        },
      }),
    );
  }
}
