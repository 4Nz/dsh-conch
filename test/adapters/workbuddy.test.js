import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkBuddyAccess } from "../../lib/providers/workbuddy/index.js";
import {
  createWorkBuddyAdapter,
  WORKBUDDY_LOCAL_SESSION_ID,
} from "../../lib/adapters/workbuddy/index.js";
import { startMockWorkBuddyServer } from "../helpers/mock-workbuddy-server.js";

async function setupAuthorizedWorkBuddy(t, serverOptions = {}, adapterOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wb-adapter-"));
  const redirectUri = "https://example.com/workbuddy/callback";
  const mock = await startMockWorkBuddyServer({
    clientId: "wb_adapter_client",
    clientSecret: "wb_adapter_secret",
    redirectUri,
    ...serverOptions,
  });
  const access = createWorkBuddyAccess({ directory: dir });
  access.setMode("openapi");
  access.saveConfig({
    client_id: "wb_adapter_client",
    client_secret: "wb_adapter_secret",
    redirect_uri: redirectUri,
    api_base_url: mock.baseUrl,
  });
  const auth = await access.startAuth();
  const issued = mock.issueAuthCodeFromAuthorizeUrl(auth.authorize_url);
  await access.completeAuth(`${redirectUri}?code=${issued.code}&state=${issued.state}`);

  const turnsFile = join(dir, "turns.json");
  const adapter = createWorkBuddyAdapter({
    access,
    turnsFile,
    pollBackoffsMs: [15, 25, 40],
    pollTimeoutMs: 500,
    ...adapterOptions,
  });

  t.after(async () => {
    await adapter.dispose?.();
    access.dispose();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, turnsFile, mock, access, adapter };
}

test("WorkBuddy Adapter：单会话能力、probeReceive、发送轮询完成与增量查询", async (t) => {
  const { mock, adapter } = await setupAuthorizedWorkBuddy(t);
  mock.state.defaultReply = {
    pollsBeforeComplete: 2,
    thinking: "先查本地目录",
    replyText: "已整理好今日待办清单",
    intermediateStreaming: true,
    permissionRequest: false,
    neverReply: false,
  };

  assert.deepEqual(adapter.capabilities(), {
    listSessions: true,
    snapshot: true,
    sendMessage: true,
    runPrompt: false,
    createSession: false,
    receiveProbe: true,
  });

  const sessions = await adapter.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, WORKBUDDY_LOCAL_SESSION_ID);
  assert.equal(sessions[0].send_allowed, true);

  const probe = await adapter.probeReceive(WORKBUDDY_LOCAL_SESSION_ID);
  assert.equal(probe.status, "ready");

  // 非法会话 ID 明确视为 closed / rejected
  const badSnap = await adapter.snapshot("other-session");
  assert.equal(badSnap.closed, true);
  const badSend = await adapter.sendMessage("other-session", "hi");
  assert.equal(badSend.status, "rejected");

  const sent = await adapter.sendMessage(WORKBUDDY_LOCAL_SESSION_ID, "整理待办", {
    messageId: "msg-wb-1",
  });
  assert.equal(sent.status, "sent");
  assert.ok(sent.external_ref);

  // 等待后台轮询完成
  let progress;
  for (let i = 0; i < 30; i++) {
    progress = await adapter.messageProgress(WORKBUDDY_LOCAL_SESSION_ID, {
      message_id: "msg-wb-1",
      content: "整理待办",
      external_ref: sent.external_ref,
      created_at: Date.now(),
    });
    if (progress.status === "completed") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(progress.status, "completed");
  assert.equal(progress.reply, "已整理好今日待办清单");

  // snapshot 与 incremental 可读出最新回复
  const snap = await adapter.snapshot(WORKBUDDY_LOCAL_SESSION_ID);
  assert.equal(snap.closed, false);
  assert.equal(snap.last_reply, "已整理好今日待办清单");
  assert.equal(snap.status_context.runtime_source, "workbuddy_openapi");

  const page = await adapter.incremental(WORKBUDDY_LOCAL_SESSION_ID, {
    uuid: sent.external_ref,
    timestamp: Date.now(),
  });
  assert.equal(page.closed, false);
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].text, "已整理好今日待办清单");
});

test("WorkBuddy Adapter：单飞串行锁拦截并发发送，probeReceive 返回 serial_busy", async (t) => {
  const { mock, adapter } = await setupAuthorizedWorkBuddy(t, {}, {
    pollBackoffsMs: [30],
    pollTimeoutMs: 600,
  });
  mock.state.defaultReply = {
    pollsBeforeComplete: 4,
    thinking: null,
    replyText: "第一条任务完成",
    intermediateStreaming: false,
    permissionRequest: false,
    neverReply: false,
  };

  const first = await adapter.startVisibleSession({
    content: "任务一",
    messageId: "msg-serial-1",
  });
  assert.equal(first.status, "started");
  assert.equal(first.session_id, WORKBUDDY_LOCAL_SESSION_ID);

  // 在途期间探针应报告 serial_busy，第二条并发发送必须直接被拒且不调用远端 POST。
  const busyProbe = await adapter.probeReceive(WORKBUDDY_LOCAL_SESSION_ID);
  assert.equal(busyProbe.status, "unready");
  assert.equal(busyProbe.blocked?.reason, "serial_busy");

  const second = await adapter.sendMessage(WORKBUDDY_LOCAL_SESSION_ID, "任务二", {
    messageId: "msg-serial-2",
  });
  assert.equal(second.status, "rejected");
  assert.match(second.reason, /在途任务/);
  assert.equal(mock.state.sendCount, 1);

  // 等待第一条完成释放单飞锁后，再发第三条应成功。
  for (let i = 0; i < 40; i++) {
    const p = await adapter.messageProgress(WORKBUDDY_LOCAL_SESSION_ID, {
      message_id: "msg-serial-1",
      content: "任务一",
      external_ref: first.external_ref,
      created_at: Date.now(),
    });
    if (p.status === "completed") break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const third = await adapter.sendMessage(WORKBUDDY_LOCAL_SESSION_ID, "任务三", {
    messageId: "msg-serial-3",
  });
  assert.equal(third.status, "sent");
  assert.equal(mock.state.sendCount, 2);
});

test("WorkBuddy Adapter：轮询超时收敛为 unknown 绝不重发，后续只读进度查询可恢复结果", async (t) => {
  const { mock, access, turnsFile, adapter } = await setupAuthorizedWorkBuddy(
    t,
    {},
    {
      pollBackoffsMs: [15],
      pollTimeoutMs: 70,
    },
  );
  mock.state.defaultReply = {
    pollsBeforeComplete: 99,
    thinking: null,
    replyText: "",
    intermediateStreaming: false,
    permissionRequest: false,
    neverReply: true,
  };

  const sent = await adapter.sendMessage(WORKBUDDY_LOCAL_SESSION_ID, "长耗时任务", {
    messageId: "msg-timeout-1",
  });
  assert.equal(sent.status, "sent");
  assert.equal(mock.state.sendCount, 1);

  // 等待超过 pollTimeoutMs，验证收敛为 unknown 且绝不重发 POST。
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(mock.state.sendCount, 1);

  const pUnknown = await adapter.messageProgress(WORKBUDDY_LOCAL_SESSION_ID, {
    message_id: "msg-timeout-1",
    content: "长耗时任务",
    external_ref: sent.external_ref,
    created_at: Date.now(),
  });
  assert.equal(pUnknown.status, "unknown");
  assert.match(pUnknown.note, /超时.*请勿自动重发/);

  // 模拟 PC 本地助理稍后终于完成回复，且模拟重启后新 Adapter 实例只读恢复结果。
  mock.pushAssistantReply("延迟完成的真实结果");
  const restartedAdapter = createWorkBuddyAdapter({
    access,
    turnsFile,
  });
  t.after(() => restartedAdapter.dispose?.());

  const recovered = await restartedAdapter.messageProgress(
    WORKBUDDY_LOCAL_SESSION_ID,
    {
      message_id: "msg-timeout-1",
      content: "长耗时任务",
      external_ref: sent.external_ref,
      created_at: Date.now(),
    },
  );
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.reply, "延迟完成的真实结果");
  assert.equal(mock.state.sendCount, 1);
});

test("WorkBuddy Adapter：本地助理离线拒绝发送；POST 服务端异常收敛为 unknown 绝不重发", async (t) => {
  const { mock, adapter } = await setupAuthorizedWorkBuddy(t);

  mock.state.online = false;
  const offlineProbe = await adapter.probeReceive(WORKBUDDY_LOCAL_SESSION_ID);
  assert.equal(offlineProbe.status, "unready");
  assert.match(offlineProbe.reason, /离线/);

  const offlineSend = await adapter.sendMessage(WORKBUDDY_LOCAL_SESSION_ID, "测试离线", {
    messageId: "msg-offline-1",
  });
  assert.equal(offlineSend.status, "rejected");
  assert.equal(mock.state.sendCount, 0);

  // 在线但 POST 返回 502 时，可能已到达远端，必须返回 unknown。
  mock.state.online = true;
  mock.state.forceSendStatus = 502;
  const unknownSend = await adapter.sendMessage(WORKBUDDY_LOCAL_SESSION_ID, "测试 502", {
    messageId: "msg-502-1",
  });
  assert.equal(unknownSend.status, "unknown");
  assert.match(unknownSend.error, /请勿自动重发/);
});

test("WorkBuddy Adapter（remote-channel 飞书模式）：单飞锁、卡片轮询完成、超时 unknown 不重发", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wb-adapter-remote-"));
  let sendCount = 0;
  let pollCount = 0;
  let replyReadyAtPoll = 2;
  let failSend = false;

  const feishuChannel = {
    kind: "feishu",
    label: "飞书",
    async discover() {
      return {
        channel: "feishu",
        channel_label: "飞书",
        ready: true,
        state: "ready",
        message: "已自动接通飞书远程通道（助理：藿藿 · 单聊就绪）",
        workbuddy_channel: {
          found: true,
          enabled: true,
          connection_mode: "webhook",
          app_id: "cli_a944dd677eb89cca",
        },
        cli_tool: {
          name: "lark-cli",
          installed: true,
          command: "/opt/homebrew/bin/lark-cli",
          logged_in: true,
          token_status: "valid",
          app_id: "cli_a944dd677eb89cca",
          user_name: "Owner",
          login_command: "lark-cli auth login",
        },
        target: {
          bot_name: "藿藿",
          bot_open_id: "ou_bot_1",
          chat_id: "oc_dm_feishu_1",
        },
        checked_at: Date.now(),
      };
    },
    async sendMessage() {
      sendCount++;
      if (failSend) {
        throw new Error("lark-cli timeout");
      }
      return {
        message_id: `om_user_${sendCount}`,
        chat_id: "oc_dm_feishu_1",
        created_at_ms: Date.now(),
      };
    },
    async listMessages() {
      pollCount++;
      if (pollCount < replyReadyAtPoll) return [];
      return [
        {
          message_id: `om_bot_${pollCount}`,
          role: "assistant",
          content: [{ type: "text", text: "飞书远程通道卡片回复完成" }],
          text: "飞书远程通道卡片回复完成",
          thinking: null,
          msg_type: "interactive",
          created_at: new Date().toISOString(),
          created_at_ms: Date.now(),
          attachments: [],
          metadata: { channel: "feishu", chat_id: "oc_dm_feishu_1" },
          is_permission_request: false,
          is_completed: true,
        },
      ];
    },
    async testConnection() {
      return {
        ok: true,
        mode: "remote-channel",
        channel: "feishu",
        duration_ms: 25,
        reply_preview: "WB_OK",
        message: "飞书远程通道连通正常",
        checked_at: Date.now(),
      };
    },
  };

  const access = createWorkBuddyAccess({
    directory: dir,
    feishuChannel,
  });
  const adapter = createWorkBuddyAdapter({
    access,
    turnsFile: join(dir, "turns.json"),
    pollBackoffsMs: [15, 25],
    pollTimeoutMs: 400,
  });
  t.after(async () => {
    await adapter.dispose?.();
    access.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const probe = await adapter.probeReceive(WORKBUDDY_LOCAL_SESSION_ID);
  assert.equal(probe.status, "ready");
  assert.equal(probe.method, "workbuddy_remote_channel");

  const first = await adapter.sendMessage(WORKBUDDY_LOCAL_SESSION_ID, "发到飞书单聊", {
    messageId: "msg-rc-1",
  });
  assert.equal(first.status, "sent");

  // 单飞锁在途拦截
  const blocked = await adapter.sendMessage(WORKBUDDY_LOCAL_SESSION_ID, "并发第二条", {
    messageId: "msg-rc-2",
  });
  assert.equal(blocked.status, "rejected");
  assert.equal(sendCount, 1);

  let prog;
  for (let i = 0; i < 30; i++) {
    prog = await adapter.messageProgress(WORKBUDDY_LOCAL_SESSION_ID, {
      message_id: "msg-rc-1",
      content: "发到飞书单聊",
      external_ref: first.external_ref,
      created_at: Date.now(),
    });
    if (prog.status === "completed") break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(prog.status, "completed");
  assert.equal(prog.reply, "飞书远程通道卡片回复完成");

  const snap = await adapter.snapshot(WORKBUDDY_LOCAL_SESSION_ID);
  assert.equal(snap.status_context.runtime_source, "workbuddy_remote_channel");

  // 发送异常收敛为 unknown，绝不自动重发
  failSend = true;
  const unk = await adapter.sendMessage(WORKBUDDY_LOCAL_SESSION_ID, "触发超时", {
    messageId: "msg-rc-unk",
  });
  assert.equal(unk.status, "unknown");
  assert.match(unk.error, /请勿自动重发/);
});
