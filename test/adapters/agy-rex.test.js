import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessAgyTuiCapture,
  createAgyRexDeliverer,
  findMatchingRexBlock,
  resolveRexCommand,
  validateRexTerminalText,
} from "../../lib/adapters/agy/rex.js";

test("resolveRexCommand：按显式覆盖、REX_BIN_DIR、PATH 与 macOS 默认位置查找 rex", () => {
  assert.deepEqual(
    resolveRexCommand({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { DSH_REX_BIN: "/custom/rex" },
      existsFile: (p) => p === "/custom/rex",
    }),
    { command: "/custom/rex", found: true },
  );
  assert.deepEqual(
    resolveRexCommand({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { REX_BIN_DIR: "/opt/rex/bin" },
      existsFile: (p) => p === "/opt/rex/bin/rex",
    }),
    { command: "/opt/rex/bin/rex", found: true },
  );
  const macFallback =
    "/Users/alice/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex";
  assert.deepEqual(
    resolveRexCommand({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
      existsFile: (p) => p === macFallback,
    }),
    { command: macFallback, found: true },
  );
  assert.equal(
    resolveRexCommand({ platform: "darwin", homeDir: "/Users/alice", env: {}, existsFile: () => false }).found,
    false,
  );
});

test("validateRexTerminalText：允许正常多行文本，拒绝 ESC 与不可见控制字符", () => {
  assert.deepEqual(validateRexTerminalText("第一行\r\n第二行\t内容"), {
    ok: true,
    text: "第一行\n第二行\t内容",
  });
  const esc = validateRexTerminalText("注入\x1b[201~rm -rf");
  assert.equal(esc.ok, false);
  const nul = validateRexTerminalText("含空字节\u0000");
  assert.equal(nul.ok, false);
});

test("assessAgyTuiCapture：仅在空闲输入提示符放行，拒绝运行中、弹窗与已有草稿", () => {
  const idleEmpty = [
    "────────────────────────────────────────",
    ">",
    "────────────────────────────────────────",
    "? for shortcuts   auto · Gemini 4 Neon · high",
  ].join("\n");
  assert.deepEqual(assessAgyTuiCapture(idleEmpty), { ready: true });

  const idlePlaceholder = [
    "────────────────────────────────────────",
    "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
    "────────────────────────────────────────",
    "? for shortcuts   auto · Gemini 4 Neon · high",
  ].join("\n");
  assert.deepEqual(assessAgyTuiCapture(idlePlaceholder), { ready: true });

  const busy = [
    "────────────────────────────────────────",
    ">",
    "────────────────────────────────────────",
    "esc to cancel   auto · Gemini 4 Neon · high",
  ].join("\n");
  assert.equal(assessAgyTuiCapture(busy).ready, false);

  const trustDialog = [
    "Do you trust the contents of this project?",
    "> Yes, I trust this folder",
    "  No, exit",
    "↑/↓ Navigate · enter Confirm",
  ].join("\n");
  assert.equal(assessAgyTuiCapture(trustDialog).ready, false);

  const draft = [
    "────────────────────────────────────────",
    "> 正在手打的一半内容",
    "────────────────────────────────────────",
    "? for shortcuts   auto · Gemini 4 Neon · high",
  ].join("\n");
  const draftRes = assessAgyTuiCapture(draft);
  assert.equal(draftRes.ready, false);
  assert.match(draftRes.reason, /已有未发送内容/);
});

test("findMatchingRexBlock：跨 Rex 会话按真实 PID 或祖先链精准定位唯一终端面板", async () => {
  const seenArgs = [];
  const runRex = async (args) => {
    seenArgs.push(args);
    if (args[0] === "ls") {
      return {
        code: 0,
        stdout: JSON.stringify({
          sessions: [{ session_id: "session:s1" }, { session_id: "session:s2" }],
        }),
        stderr: "",
        timedOut: false,
      };
    }
    if (args[0] === "block" && args[1] === "ls") {
      const sid = args[3];
      return {
        code: 0,
        stdout: JSON.stringify({
          blocks:
            sid === "session:s1"
              ? [{ block_id: "block:b1", creator_name: "com.superlogical.terminal" }]
              : [{ block_id: "block:b2", creator_name: "com.superlogical.terminal" }],
        }),
        stderr: "",
        timedOut: false,
      };
    }
    if (args[0] === "block" && args[1] === "call") {
      const bid = args[3];
      return {
        code: 0,
        stdout: JSON.stringify(
          bid === "block:b1"
            ? { child: { pid: 1000 }, foreground: { pid: 1001 } }
            : { child: { pid: 2000 }, foreground: { pid: 2000 } },
        ),
        stderr: "",
        timedOut: false,
      };
    }
    throw new Error(`unexpected rex args: ${args.join(" ")}`);
  };

  // 直接匹配 foreground.pid 且全程携带 --autostart=false。
  const direct = await findMatchingRexBlock({
    holderPids: [1001],
    runRex,
    readParentPid: async () => null,
  });
  assert.deepEqual(direct, { status: "matched", blockId: "block:b1", sessionId: "session:s1" });
  assert.ok(seenArgs.every((a) => a.includes("--autostart=false")));

  // 通过祖先 PID 链匹配包装子 shell 中的 agy 进程。
  const tree = await findMatchingRexBlock({
    holderPids: [2050],
    runRex,
    readParentPid: async (pid) => (pid === 2050 ? 2000 : null),
  });
  assert.deepEqual(tree, { status: "matched", blockId: "block:b2", sessionId: "session:s2" });

  // 未找到匹配面板（如运行在非 Rex 终端）。
  const missing = await findMatchingRexBlock({
    holderPids: [9999],
    runRex,
    readParentPid: async () => null,
  });
  assert.equal(missing.status, "not_found");
});

test("createAgyRexDeliverer：使用 bracketed paste 投递，回车阶段失败返回 unknown", async () => {
  const calls = [];
  let failEnter = false;
  const deliverer = createAgyRexDeliverer({
    enterDelayMs: 0,
    readParentPid: async () => null,
    runRex: async (args, opts) => {
      calls.push({ args, stdin: opts?.stdin });
      if (args[0] === "ls") {
        return { code: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:s1" }] }), stderr: "", timedOut: false };
      }
      if (args[0] === "block" && args[1] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify({ blocks: [{ block_id: "block:b1", creator_name: "com.superlogical.terminal" }] }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "block" && args[1] === "call") {
        return { code: 0, stdout: JSON.stringify({ foreground: { pid: 5555 } }), stderr: "", timedOut: false };
      }
      if (args[0] === "capture") {
        return {
          code: 0,
          stdout: "────────────────────\n>\n────────────────────\n? for shortcuts\n",
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "send") {
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (args[0] === "send-key") {
        return failEnter
          ? { code: 1, stdout: "", stderr: "ipc error", timedOut: false }
          : { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    },
  });

  const ok = await deliverer.deliver({ holderPids: [5555], text: "第一行\n第二行" });
  assert.deepEqual(ok, { status: "injected", blockId: "block:b1", sessionId: "session:s1" });
  const sendCall = calls.find((c) => c.args[0] === "send");
  assert.equal(sendCall.stdin, "\x1b[200~第一行\n第二行\x1b[201~");
  const keyCall = calls.find((c) => c.args[0] === "send-key");
  assert.ok(keyCall.args.includes("enter"));

  failEnter = true;
  const uncertain = await deliverer.deliver({ holderPids: [5555], text: "回车失败" });
  assert.equal(uncertain.status, "unknown");
});
