import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSetupService } from "../../lib/services/setup.js";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function makeHarness(root, { pluginVersion = "0.3.3", envExtra = {}, nodePath = "/usr/local/bin/node" } = {}) {
  const homeDir = join(root, "home");
  mkdirSync(homeDir, { recursive: true });
  const channelEntry = join(root, "lib", "channel", "main.js");
  const sidecarEntry = join(root, "lib", "agy-bridge", "main.js");
  mkdirSync(join(root, "lib", "channel"), { recursive: true });
  mkdirSync(join(root, "lib", "agy-bridge"), { recursive: true });
  writeFileSync(channelEntry, "// channel\n");
  writeFileSync(sidecarEntry, "// sidecar\n");
  const stateFile = join(root, "data", "setup-state.json");
  const setup = createSetupService({
    run: async (args) => {
      if (args[0] === "--version") return { code: 0, stdout: "2.1.80", stderr: "", timedOut: false };
      if (args[0] === "--dangerously-load-development-channels") return { code: 1, stdout: "", stderr: "argument missing", timedOut: false };
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    codexRunner: async () => ({ code: 0, stdout: "0.2.0", stderr: "", timedOut: false }),
    agyRunner: async () => ({ code: 0, stdout: "1.0.0", stderr: "", timedOut: false }),
    channel: { registrations: () => [], probe: async () => ({ status: "not_registered" }) },
    listAgents: async () => [],
    channelCredentials: { reset: () => ({ token: "ch-tok" }), verify: () => true },
    agyBridgeCredentials: { reset: () => ({ token: "agy-tok" }), verify: () => true },
    notificationCredentials: { ensure: () => ({ created: false, file: join(root, "notif.json") }), status: () => ({ configured: true, file: join(root, "notif.json") }) },
    pushServerStatus: () => ({ listening: true, host: "127.0.0.1", port: 37421, error: null }),
    homeDir,
    env: { HOME: homeDir, SHELL: "/bin/zsh", DSH_AGENT_RELAY_PORT: "37421", ...envExtra },
    platform: "darwin",
    nodePath,
    channelEntry,
    agySidecarEntry: sidecarEntry,
    stateFile,
    pluginVersion,
  });
  return { setup, homeDir, stateFile, sidecarEntry, channelEntry };
}

test("首次安装不触碰任何外部 Agent 目录，展示首次引导并支持暂不提示", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-setup-first-"));
  try {
    const { setup, homeDir } = makeHarness(root, { pluginVersion: "0.3.3" });
    const overview = await setup.syncOnStartup();
    assert.equal(overview.first_time, true);
    assert.equal(overview.upgraded, false);
    assert.equal(overview.auto_synced_count, 0);
    assert.equal(overview.needs_attention, false);
    assert.equal(overview.show_banner, true);
    assert.equal(existsSync(join(homeDir, ".claude")), false);
    assert.equal(existsSync(join(homeDir, ".codex")), false);
    assert.equal(existsSync(join(homeDir, ".gemini")), false);

    const dismissed = await setup.dismissNotice();
    assert.equal(dismissed.dismissed, true);
    assert.equal(dismissed.show_banner, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("版本更新时自动更新已接入 Agent 的过期 Skill 与 Sidecar，绝不触碰未接入 Agent", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-setup-upgrade-"));
  try {
    // 1. 先以 0.3.2 写入状态并模拟已接入 Codex（含旧版 dsh-notify 与旧版可选 claude-notify）和 Antigravity（旧 sidecar）
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      join(root, "data", "setup-state.json"),
      JSON.stringify({ last_seen_version: "0.3.2", previous_version: null, dismissed_version: "0.3.2", last_synced_version: "0.3.2", last_checked_at: 1 }),
    );
    const { setup, homeDir, sidecarEntry } = makeHarness(root, { pluginVersion: "0.3.3" });

    // Codex 已接入旧版 dsh-notify + 旧版 claude-notify（带受管摘要）+ 最新 create-agent-notify
    const codexDshNotifyDir = join(homeDir, ".codex", "skills", "dsh-notify");
    mkdirSync(codexDshNotifyDir, { recursive: true });
    writeFileSync(join(codexDshNotifyDir, "SKILL.md"), "# old dsh-notify\n");
    writeFileSync(join(codexDshNotifyDir, "send.mjs"), "// old send\n");

    const codexClaudeNotifyDir = join(homeDir, ".codex", "skills", "claude-notify");
    mkdirSync(codexClaudeNotifyDir, { recursive: true });
    const oldFiles = {
      "SKILL.md": "# old claude-notify\n",
      "send.mjs": "// old send\n",
      "directory.mjs": "// old dir\n",
      "start.mjs": "// old start\n",
      "open.mjs": "// old open\n",
    };
    const digests = {};
    for (const [name, content] of Object.entries(oldFiles)) {
      writeFileSync(join(codexClaudeNotifyDir, name), content);
      digests[name] = sha256(content);
    }
    writeFileSync(join(codexClaudeNotifyDir, ".agent-relay-skill.json"), JSON.stringify({ format: 2, files: digests }));

    // Antigravity 已接入旧版 sidecar.json（指向旧 Electron 路径）+ 旧 dsh-notify + 有效 token
    const agySidecarDir = join(homeDir, ".gemini", "config", "sidecars", "dsh-agent-relay");
    mkdirSync(agySidecarDir, { recursive: true });
    writeFileSync(
      join(agySidecarDir, "sidecar.json"),
      JSON.stringify({
        command: "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
        args: [sidecarEntry],
        restart_policy: "always",
        display_name: "DSH Agent Relay Bridge",
        env: { DSH_AGENT_RELAY_PORT: "37421" },
      }, null, 2) + "\n",
    );
    const agyTokenDir = join(homeDir, ".gemini", "config", "agent-relay");
    mkdirSync(agyTokenDir, { recursive: true });
    writeFileSync(join(agyTokenDir, "agy-bridge-token"), "agy-tok\n");

    // 2. 启动 0.3.3 自动校验并安全更新过期项
    const overview = await setup.syncOnStartup();
    assert.equal(overview.upgraded, true);
    assert.equal(overview.previous_version, "0.3.2");
    assert.equal(overview.plugin_version, "0.3.3");
    assert.equal(overview.first_time, false);
    assert.equal(overview.show_banner, true);

    const claudeView = overview.agents.find((a) => a.agent === "claude");
    const codexView = overview.agents.find((a) => a.agent === "codex");
    const agyView = overview.agents.find((a) => a.agent === "agy");

    // 未接入的 Claude 绝不被触碰
    assert.equal(claudeView.configured, false);
    assert.equal(claudeView.updated_items.length, 0);
    assert.equal(existsSync(join(homeDir, ".claude")), false);

    // Codex 过期的 dsh-notify 和 claude-notify 均已自动更新
    assert.equal(codexView.configured, true);
    assert.ok(codexView.updated_items.includes("skill"));
    assert.ok(codexView.updated_items.includes("claude-notify"));
    assert.ok(codexView.installed_optional_skills.includes("claude-notify"));

    // Antigravity 的 sidecar.json 已自动修复为独立 Node 路径
    assert.equal(agyView.configured, true);
    assert.ok(agyView.updated_items.includes("agy_sidecar"));
    const fixedSidecar = JSON.parse(readFileSync(join(agySidecarDir, "sidecar.json"), "utf8"));
    assert.equal(fixedSidecar.command, "/usr/local/bin/node");

    // Codex 与 Antigravity 仍有 missing 的 create-agent-notify / skill，调用 syncConfigured 一键补齐，仍不碰 Claude
    assert.equal(overview.needs_attention, true);
    const synced = await setup.syncConfigured();
    assert.equal(synced.needs_attention, false);
    assert.equal(existsSync(join(homeDir, ".claude")), false);

    // 确认提示后横幅关闭
    const dismissed = await setup.dismissNotice();
    assert.equal(dismissed.show_banner, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("冲突文件绝不自动覆盖，且禁用自动同步环境变量生效", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-setup-conflict-"));
  try {
    const { setup, homeDir } = makeHarness(root, {
      pluginVersion: "0.3.3",
      envExtra: { DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC: "1" },
    });
    // 人工改过的 claude-notify（无受管摘要 -> conflict）与过期 dsh-notify
    const codexDshDir = join(homeDir, ".codex", "skills", "dsh-notify");
    mkdirSync(codexDshDir, { recursive: true });
    writeFileSync(join(codexDshDir, "SKILL.md"), "# old\n");
    writeFileSync(join(codexDshDir, "send.mjs"), "// old\n");

    const codexCustomDir = join(homeDir, ".codex", "skills", "claude-notify");
    mkdirSync(codexCustomDir, { recursive: true });
    writeFileSync(join(codexCustomDir, "SKILL.md"), "# user custom edits\n");

    const overview = await setup.syncOnStartup();
    assert.equal(overview.auto_synced_count, 0);
    assert.equal(overview.needs_attention, true);
    assert.equal(readFileSync(join(codexDshDir, "SKILL.md"), "utf8"), "# old\n");

    // 一键修复仍不得覆盖用户手工改过的 conflict 文件，且 needs_attention 保持为 true
    const synced = await setup.syncConfigured();
    assert.equal(readFileSync(join(codexCustomDir, "SKILL.md"), "utf8"), "# user custom edits\n");
    assert.equal(synced.needs_attention, true);
    const afterDismiss = await setup.dismissNotice();
    assert.equal(afterDismiss.show_banner, true, "存在冲突或待修复项时横幅不能被误关");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
