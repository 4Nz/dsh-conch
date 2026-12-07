import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildChildEnv,
  isElectronRuntime,
  needsElectronRunAsNode,
  resolveNodeExecutable,
} from "../../lib/services/node-runtime.js";
import { createSetupService } from "../../lib/services/setup.js";

test("非 Electron 环境下 resolveNodeExecutable 直接返回 execPath，buildChildEnv 不改写环境", () => {
  const env = { PATH: "/usr/local/bin:/usr/bin" };
  assert.equal(isElectronRuntime({ versions: { node: "24.14.0" }, env }), false);
  assert.equal(
    resolveNodeExecutable({ env, platform: "darwin", execPath: "/opt/homebrew/bin/node", versions: { node: "24.14.0" } }),
    "/opt/homebrew/bin/node",
  );
  assert.equal(buildChildEnv("claude", { env, platform: "darwin", execPath: "/opt/homebrew/bin/node", versions: { node: "24.14.0" } }), undefined);
});

test("DSH 桌面版（macOS Electron）优先解析 DSH_PRIMARY_RUNTIME 内置独立 Node", () => {
  const electron = "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness";
  const primary = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime";
  const bundled = `${primary}/dependencies/node/bin/node`;
  const wrapper = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/bin/node";
  const files = new Set([electron, bundled, wrapper, "/opt/homebrew/bin/node"]);
  const env = {
    ELECTRON_RUN_AS_NODE: "1",
    DSH_DESKTOP_NODE_EXECUTABLE: electron,
    DSH_PRIMARY_RUNTIME: primary,
    PATH: `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/bin:/opt/homebrew/bin`,
  };
  const resolved = resolveNodeExecutable({
    env,
    platform: "darwin",
    execPath: electron,
    versions: { node: "24.21.0", electron: "39.0.0" },
    existsFile: (p) => files.has(p),
    isDesktopWrapper: () => false,
  });
  assert.equal(resolved, bundled);
  assert.equal(needsElectronRunAsNode(resolved, { env, platform: "darwin", execPath: electron, versions: { electron: "39.0.0" } }), false);
});

test("DSH 桌面版（Windows Electron）解析 primary-runtime 内置 node.exe 并跳过 runtime/bin wrapper", () => {
  const electron = "C:\\Users\\demo\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe";
  const primary = "C:\\Users\\demo\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\primary-runtime";
  const bundled = `${primary}\\dependencies\\node\\node.exe`;
  const files = new Set([electron, bundled]);
  const env = {
    ELECTRON_RUN_AS_NODE: "1",
    DSH_PRIMARY_RUNTIME: primary,
    Path: "C:\\Users\\demo\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\bin",
  };
  const resolved = resolveNodeExecutable({
    env,
    platform: "win32",
    execPath: electron,
    versions: { node: "24.21.0", electron: "39.0.0" },
    existsFile: (p) => files.has(p),
    isDesktopWrapper: () => false,
  });
  assert.equal(resolved, bundled);
});

test("DSH 桌面版缺少 primary-runtime 内置 Node 时回退 PATH 真实 node 并跳过桌面 wrapper", () => {
  const electron = "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness";
  const wrapper = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/bin/node";
  const systemNode = "/opt/homebrew/bin/node";
  const files = new Set([electron, wrapper, systemNode]);
  const env = {
    ELECTRON_RUN_AS_NODE: "1",
    DSH_DESKTOP_NODE_EXECUTABLE: electron,
    DSH_PRIMARY_RUNTIME: "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime",
    PATH: `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/bin:/opt/homebrew/bin`,
  };
  const resolved = resolveNodeExecutable({
    env,
    platform: "darwin",
    execPath: electron,
    versions: { node: "24.21.0", electron: "39.0.0" },
    existsFile: (p) => files.has(p),
    isDesktopWrapper: (p) => p === wrapper,
  });
  assert.equal(resolved, systemNode);
});

test("buildChildEnv 为外部 CLI 剥离 ELECTRON_RUN_AS_NODE，仅在直接执行 Electron 时保留", () => {
  const electron = "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness";
  const env = {
    PATH: "/usr/bin",
    ELECTRON_RUN_AS_NODE: "1",
    DSH_DESKTOP_NODE_EXECUTABLE: electron,
    CUSTOM_FLAG: "keep",
  };
  const externalEnv = buildChildEnv("/opt/homebrew/bin/claude", {
    env,
    platform: "darwin",
    execPath: electron,
    versions: { electron: "39.0.0" },
  });
  assert.ok(externalEnv);
  assert.equal(externalEnv.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(externalEnv.DSH_DESKTOP_NODE_EXECUTABLE, undefined);
  assert.equal(externalEnv.CUSTOM_FLAG, "keep");

  const electronEnv = buildChildEnv(electron, {
    env,
    platform: "darwin",
    execPath: electron,
    versions: { electron: "39.0.0" },
  });
  assert.ok(electronEnv);
  assert.equal(electronEnv.ELECTRON_RUN_AS_NODE, "1");
});

test("setup 在 DSH 桌面版 Electron 环境下写入独立 Node 到 Antigravity Sidecar 与 Claude MCP 并修复旧 Electron 路径", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-desktop-setup-"));
  try {
    const isWin = process.platform === "win32";
    const primary = join(root, "runtime", "primary-runtime");
    const bundledNode = isWin
      ? join(primary, "dependencies", "node", "node.exe")
      : join(primary, "dependencies", "node", "bin", "node");
    mkdirSync(isWin ? join(primary, "dependencies", "node") : join(primary, "dependencies", "node", "bin"), { recursive: true });
    writeFileSync(bundledNode, isWin ? "exe" : "#!/bin/sh\n");
    const channelEntry = join(root, "lib", "channel", "main.js");
    const sidecarEntry = join(root, "lib", "agy-bridge", "main.js");
    mkdirSync(join(root, "lib", "channel"), { recursive: true });
    mkdirSync(join(root, "lib", "agy-bridge"), { recursive: true });
    writeFileSync(channelEntry, "// channel\n");
    writeFileSync(sidecarEntry, "// sidecar\n");

    const homeDir = join(root, "home");
    mkdirSync(join(homeDir, ".gemini", "config", "sidecars", "dsh-agent-relay"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini", "antigravity"), { recursive: true });
    writeFileSync(join(homeDir, ".gemini", "antigravity", "installation_id"), "test-id\n");
    // 模拟升级前由桌面版错误写入 Electron 路径的旧 sidecar.json
    const sidecarFile = join(homeDir, ".gemini", "config", "sidecars", "dsh-agent-relay", "sidecar.json");
    writeFileSync(
      sidecarFile,
      JSON.stringify({
        command: "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
        args: [sidecarEntry],
        restart_policy: "always",
        display_name: "DSH Agent Relay Bridge",
        env: { DSH_AGENT_RELAY_PORT: "37421" },
      }, null, 2) + "\n",
    );

    const env = {
      ELECTRON_RUN_AS_NODE: "1",
      DSH_PRIMARY_RUNTIME: primary,
      DSH_AGENT_RELAY_PORT: "37421",
      HOME: homeDir,
      SHELL: "/bin/zsh",
    };
    const mcpCalls = [];
    const setup = createSetupService({
      run: async (args) => {
        if (args[0] === "--version") return { code: 0, stdout: "2.1.80", stderr: "", timedOut: false };
        if (args[0] === "--dangerously-load-development-channels") return { code: 1, stdout: "", stderr: "argument missing", timedOut: false };
        if (args[0] === "mcp" && args[1] === "add-json") {
          const parsed = JSON.parse(args[5]);
          mcpCalls.push(parsed);
          writeFileSync(join(homeDir, ".claude.json"), JSON.stringify({ mcpServers: { "agent-relay": parsed } }));
          return { code: 0, stdout: "ok", stderr: "", timedOut: false };
        }
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
      codexRunner: async () => ({ code: 0, stdout: "0.1.0", stderr: "", timedOut: false }),
      agyRunner: async () => ({ code: 0, stdout: "1.0.0", stderr: "", timedOut: false }),
      channel: { registrations: () => [], probe: async () => ({ status: "not_registered" }) },
      listAgents: async () => [],
      channelCredentials: { reset: () => ({ token: "tok" }), verify: () => true },
      agyBridgeCredentials: { reset: () => ({ token: "agy-tok" }), verify: () => true },
      notificationCredentials: { ensure: () => ({ created: false, file: join(root, "notif.json") }), status: () => ({ exists: true, file: join(root, "notif.json") }) },
      homeDir,
      env,
      platform: process.platform,
      channelEntry,
      agySidecarEntry: sidecarEntry,
    });

    const before = await setup.check("agy");
    assert.equal(before.items.find((i) => i.key === "agy_sidecar")?.status, "outdated");

    await setup.install("agy");
    const fixedSidecar = JSON.parse(readFileSync(sidecarFile, "utf8"));
    assert.equal(fixedSidecar.command, bundledNode);
    assert.equal(fixedSidecar.env.ELECTRON_RUN_AS_NODE, undefined);

    await setup.install("claude");
    assert.equal(mcpCalls.length, 1);
    assert.equal(mcpCalls[0].command, bundledNode);
    assert.equal(mcpCalls[0].env, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
