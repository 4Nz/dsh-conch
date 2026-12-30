import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canSendToTarget,
  hasCapability,
  isLockConflictError,
  pickPreferredInstallAgent,
  recommendOptionalSkills,
  sendDisabledReason,
  summarizeSetupAgent,
} from "../../lib/client/types.js";

test("isLockConflictError 仅识别 runtime_lock_conflict 错误码", () => {
  assert.equal(isLockConflictError({ code: "runtime_lock_conflict" }), true);
  assert.equal(isLockConflictError({ code: "unavailable" }), false);
  assert.equal(isLockConflictError(null), false);
  assert.equal(isLockConflictError("runtime_lock_conflict"), false);
});

test("hasCapability、canSendToTarget 与 sendDisabledReason 按能力与快照校验发送权限", () => {
  const capabilities = [
    { agent: "claude", capabilities: { sendMessage: true, snapshot: true } },
    { agent: "codex", capabilities: { sendMessage: true, snapshot: true } },
    { agent: "agy", capabilities: { sendMessage: true, snapshot: true } },
    { agent: "grok", capabilities: { sendMessage: true, snapshot: true } },
    { agent: "readonly", capabilities: { sendMessage: false, snapshot: true } },
  ];

  assert.equal(hasCapability(capabilities, "claude", "sendMessage"), true);
  assert.equal(hasCapability(capabilities, "readonly", "sendMessage"), false);
  assert.equal(hasCapability(capabilities, "missing", "sendMessage"), false);

  // Claude 不要求先查快照即可发送。
  assert.equal(
    canSendToTarget(capabilities, null, { agent: "claude", external_session_id: "c1" }),
    true,
  );
  assert.equal(
    canSendToTarget(capabilities, null, { agent: "readonly", external_session_id: "r1" }),
    false,
  );
  assert.equal(
    sendDisabledReason(null, { agent: "readonly", external_session_id: "r1" }),
    "该 Agent 不支持发送消息或能力尚未加载",
  );

  // Codex / Antigravity 需要匹配当前会话且 send_allowed=true 的快照。
  assert.equal(
    canSendToTarget(capabilities, null, { agent: "codex", external_session_id: "x1" }),
    false,
  );
  assert.equal(
    sendDisabledReason(null, { agent: "codex", external_session_id: "x1" }),
    "请先查阅会话，核对是否支持发送",
  );

  const deniedSnapshot = {
    agent: "codex",
    external_session_id: "x1",
    value: { send_allowed: false, send_reason: "会话已归档" },
  };
  assert.equal(
    canSendToTarget(capabilities, deniedSnapshot, { agent: "codex", external_session_id: "x1" }),
    false,
  );
  assert.equal(
    sendDisabledReason(deniedSnapshot, { agent: "codex", external_session_id: "x1" }),
    "会话已归档",
  );

  const allowedSnapshot = {
    agent: "agy",
    external_session_id: "a1",
    value: { send_allowed: true },
  };
  assert.equal(
    canSendToTarget(capabilities, allowedSnapshot, { agent: "agy", external_session_id: "a1" }),
    true,
  );
  // 快照属于其他会话时不得放行。
  assert.equal(
    canSendToTarget(capabilities, allowedSnapshot, { agent: "agy", external_session_id: "a2" }),
    false,
  );
  // Grok 同样要求核对当前会话快照 send_allowed=true（活跃 TUI 持有时禁止发送）。
  assert.equal(
    canSendToTarget(capabilities, null, { agent: "grok", external_session_id: "g1" }),
    false,
  );
  assert.equal(
    canSendToTarget(
      capabilities,
      { agent: "grok", external_session_id: "g1", value: { send_allowed: true } },
      { agent: "grok", external_session_id: "g1" },
    ),
    true,
  );
});

test("pickPreferredInstallAgent 与 summarizeSetupAgent 正确挑选待处理 Agent 并汇总状态", () => {
  const overview = {
    plugin_version: "0.3.4",
    previous_version: "0.3.3",
    upgraded: true,
    dismissed: false,
    first_time: false,
    auto_synced_count: 1,
    needs_attention: true,
    show_banner: true,
    checked_at: 1,
    agents: [
      {
        agent: "claude",
        configured: true,
        overall: "ok",
        version: "1.0.0",
        installed_optional_skills: [],
        outdated: [],
        missing: [],
        conflict: [],
        updated_items: ["skill"],
        next_steps: [],
      },
      {
        agent: "codex",
        configured: true,
        overall: "needs_action",
        version: "0.9.0",
        installed_optional_skills: [],
        outdated: [{ key: "skill", status: "outdated", message: "旧版本" }],
        missing: [],
        conflict: [],
        updated_items: [],
        next_steps: [],
      },
      {
        agent: "agy",
        configured: true,
        overall: "needs_action",
        version: null,
        installed_optional_skills: [],
        outdated: [],
        missing: [],
        conflict: [{ key: "agy_sidecar", status: "conflict", message: "冲突" }],
        updated_items: [],
        next_steps: [],
      },
    ],
  };

  assert.equal(pickPreferredInstallAgent(overview, "agy"), "agy");
  assert.equal(pickPreferredInstallAgent(overview), "codex");
  assert.equal(pickPreferredInstallAgent(null), "claude");

  assert.deepEqual(summarizeSetupAgent(overview.agents[0]), {
    parts: ["已自动更新 1 项"],
    tone: "muted",
  });
  assert.deepEqual(summarizeSetupAgent(overview.agents[1]), {
    parts: ["1 项待更新"],
    tone: "warn",
  });
  assert.deepEqual(summarizeSetupAgent(overview.agents[2]), {
    parts: ["1 项有人工改动冲突（未自动覆盖）"],
    tone: "error",
  });
});

test("recommendOptionalSkills 支持同 Agent 跨会话自动推荐，豆包单向接收方除外", () => {
  const catalog = [
    { name: "claude-notify", label: "向 Claude", target_agent: "claude", files: ["SKILL.md", "send.mjs"], available: true, reason: null },
    { name: "codex-notify", label: "向 Codex", target_agent: "codex", files: ["SKILL.md", "send.mjs"], available: true, reason: null },
    { name: "agy-notify", label: "向 Agy", target_agent: "agy", files: ["SKILL.md", "send.mjs"], available: true, reason: null },
    { name: "hermes-notify", label: "向 Hermes", target_agent: "hermes", files: ["SKILL.md", "send.mjs"], available: true, reason: null },
    { name: "doubao-notify", label: "向豆包", target_agent: "doubao", files: ["SKILL.md", "send.mjs"], available: true, reason: null },
  ];
  const overview = {
    plugin_version: "0.4.0",
    previous_version: null,
    upgraded: false,
    dismissed: false,
    first_time: false,
    auto_synced_count: 0,
    needs_attention: false,
    show_banner: false,
    checked_at: 1,
    agents: [],
    detected_agents: {
      claude: { installed: true, reason: "Claude Code 2.1.80" },
      codex: { installed: true, reason: "Codex 0.2.0" },
      agy: { installed: false, reason: "未安装" },
      hermes: { installed: true, reason: "Hermes 1.0.0" },
      doubao: { installed: true, reason: "豆包已连接" },
    },
  };

  assert.deepEqual(
    recommendOptionalSkills("claude", catalog, [], overview),
    ["claude-notify", "codex-notify", "hermes-notify", "doubao-notify"],
  );
  assert.deepEqual(
    recommendOptionalSkills("codex", catalog, [], overview),
    ["claude-notify", "codex-notify", "hermes-notify", "doubao-notify"],
  );
  assert.deepEqual(
    recommendOptionalSkills("doubao", catalog, [], overview),
    ["claude-notify", "codex-notify", "hermes-notify"],
  );
});
