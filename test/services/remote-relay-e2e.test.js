import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";
import { createBridgeService } from "../../lib/services/bridge/index.js";
import { createRemoteManager } from "../../lib/services/remote/manager.js";
import { createRelayService } from "../../lib/services/relay/index.js";
import { createRemoteMessageRoutes } from "../../lib/services/remote-message-http.js";
import { createMessageRoutes } from "../../lib/services/message-http.js";
import { createPushServer } from "../../lib/services/push.js";
import { createNotificationCredentialService } from "../../lib/services/credentials.js";
import { sendMessage } from "../../skills/claude-notify/send.mjs";

function createFakeAdapter(agent, state) {
  return {
    agent,
    capabilities: () => ({
      listSessions: true,
      snapshot: true,
      sendMessage: true,
      runPrompt: false,
      createSession: false,
    }),
    async listSessions() {
      return state.sessions;
    },
    async snapshot(sessionId) {
      const s = state.sessions.find((x) => x.id === sessionId);
      if (!s) {
        return {
          closed: true,
          title: null,
          cwd: null,
          cursor: null,
          last_activity_at: null,
          runtime: "unknown",
          held: false,
          runtime_error: null,
          check_error: null,
          finished_turn: null,
          last_reply: null,
        };
      }
      return {
        closed: false,
        title: s.title,
        cwd: s.cwd,
        cursor: { uuid: "cur-0", timestamp: 1000 },
        last_activity_at: 1000,
        runtime: "idle",
        held: true,
        runtime_error: null,
        send_allowed: true,
        check_error: null,
        finished_turn: null,
        last_reply: "准备就绪",
      };
    },
    async incremental(sessionId) {
      return {
        title: state.sessions.find((x) => x.id === sessionId)?.title ?? null,
        events: state.events ?? [],
        cursor: { uuid: "cur-1", timestamp: 2000 },
        has_more: false,
        closed: false,
      };
    },
    async sendMessage(sessionId, text) {
      state.sent.push({ sessionId, text });
      return { status: "sent", external_ref: `ref-${state.sent.length}` };
    },
    async messageProgress() {
      return {
        status: "completed",
        turn_id: "turn-1",
        reply: "远端已完成处理",
        truncated: false,
        note: "ok",
      };
    },
    async runPrompt() {
      return { status: "rejected", reason: "unsupported" };
    },
  };
}

function createStubScheduler() {
  const tasks = new Map();
  let seq = 1;
  return {
    async create(input) {
      const id = `sched-${seq++}`;
      tasks.set(id, { id, status: "active", ...input });
      return id;
    },
    async delete({ id }) {
      return tasks.delete(id);
    },
    async catalog() {
      return [...tasks.values()];
    },
  };
}

function createStubTransport() {
  const delivered = [];
  return {
    delivered,
    async idle() {
      return true;
    },
    async deliver(sessionId, notice) {
      delivered.push({ sessionId, notice });
      return { status: "delivered" };
    },
    async confirm() {
      return "delivered";
    },
  };
}

test("跨设备全链路：隐身404、Commit-Reveal三阶段配对、默认只读拦截、跨机发送与防重、Outbox两阶段、关闸不杀订阅、撤销墓碑签名、防降级404", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "relay-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "relay-b-"));
  const storeA = openRelayStore({ dataDir: dirA });
  const storeB = openRelayStore({ dataDir: dirB });
  const nowRef = { value: 1_700_000_000_000 };
  const now = () => nowRef.value;

  const stateA = {
    sessions: [{ id: "same-sess-uuid", title: "A本机会话", cwd: "/a/repo", last_activity_at: 1000, runtime: "idle", held: true, send_allowed: true }],
    events: [],
    sent: [],
  };
  const stateB = {
    sessions: [
      { id: "11111111-1111-4111-8111-111111111111", title: "B工作机会话", cwd: "/b/secret/repo", last_activity_at: 1000, runtime: "idle", held: true, send_allowed: true },
      { id: "same-sess-uuid", title: "B同名同ID会话", cwd: "/b/other", last_activity_at: 1000, runtime: "idle", held: true, send_allowed: true },
    ],
    events: [{ id: "e-1", kind: "turn", text: "工作机已完成单元测试", cursor: { uuid: "cur-1", timestamp: 2000 } }],
    sent: [],
  };
  const adaptersA = createAdapterRegistry([createFakeAdapter("claude", stateA)]);
  const adaptersB = createAdapterRegistry([createFakeAdapter("claude", stateB)]);

  let bridgeARef = null;
  let bridgeBRef = null;
  const remoteA = createRemoteManager({
    dataDir: dirA,
    store: storeA,
    adapters: adaptersA,
    getBridge: () => bridgeARef,
    now,
  });
  const remoteB = createRemoteManager({
    dataDir: dirB,
    store: storeB,
    adapters: adaptersB,
    getBridge: () => bridgeBRef,
    port: 0,
    now,
  });
  const transportA = createStubTransport();
  const bridgeA = createBridgeService({
    store: storeA,
    adapters: adaptersA,
    resolveAdapter: remoteA.resolveAdapter,
    scheduler: createStubScheduler(),
    transport: transportA,
    createSession: async (ctx) => `dsh-${ctx.deviceId ?? "local"}-${ctx.externalSessionId}`,
    now,
  });
  bridgeARef = bridgeA;

  const relayA = createRelayService({
    store: storeA,
    adapters: adaptersA,
    resolveAdapter: remoteA.resolveAdapter,
    remoteManager: remoteA,
    bridge: bridgeA,
    subscriptions: null,
    checks: null,
    notifications: { drain: async () => {} },
    listDshSessions: async () => [],
  });

  let pushServerA = null;
  let legacyServer = null;
  try {
    // 1. B 开启总闸（回环随机端口）
    const gate = await remoteB.host.startGate({ listen_mode: "loopback", port: 0, ttl_seconds: 3600 });
    const endpointB = gate.bound_addresses[0];
    assert.equal(gate.running, true);

    // 2. 非配对期匿名探测：静默空 404 且无自定义头；probe 识别为网络可达、无需 Tunnel
    const rawAnon = await fetch(`${endpointB}/api/remote/v1/pair/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(rawAnon.status, 404);
    assert.equal(await rawAnon.text(), "");
    assert.equal(rawAnon.headers.get("x-conch-protocol"), null);

    const probed = await remoteA.client.probe({ endpoint_url: endpointB });
    assert.equal(probed.reachable, true);
    assert.equal(probed.needs_tunnel, false);

    // 3. 配对码错 5 次自动作废
    remoteB.host.generateCode();
    for (let i = 0; i < 5; i++) {
      const bad = await fetch(`${endpointB}/api/remote/v1/pair/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pairing_code: "WRONG-CODE", peer_device_id: "x", peer_name: "x" }),
      });
      assert.equal(bad.status, 404);
    }
    assert.equal(remoteB.host.status().pairing_window.active, false);

    // 冷却过后重新生成配对码，完成 Commit-Reveal + 独立 6 位 SAS + 默认只读审批 + pair.confirm
    nowRef.value += 65_000;
    const { pairing_code } = remoteB.host.generateCode();
    const started = await remoteA.client.startPairing({
      endpoint_url: endpointB,
      pairing_code,
      name: "工作机B",
    });
    assert.equal(started.status, "waiting_approval");
    assert.match(started.sas_code, /^\d{6}$/);

    const pendingOnB = remoteB.host.status().pending_approvals;
    assert.equal(pendingOnB.length, 1);
    assert.equal(pendingOnB[0].sas_code, started.sas_code);

    // B 同意配对（默认最小权限：read=true, notify=true, send=false，隐藏 cwd）
    const grant = remoteB.host.approvePairing({
      pair_request_id: pendingOnB[0].pair_request_id,
    });
    assert.equal(grant.permissions.send, false);
    assert.equal(grant.status, "pending_confirm");

    // A 调 POST pair/poll 并自动完成 pair.confirm 激活
    const paired = await remoteA.client.pollPairing(started.pairing_session_id);
    assert.equal(paired.status, "approved");
    assert.equal(remoteB.host.status().grants[0].status, "active");
    const peerB = paired.peer;

    // 4. 列表与 cwd 脱敏 + 本机与远端同 external_session_id 路由互不冲突
    const remoteSessions = await relayA.call("sessions", { device_id: peerB.remote_device_id, agent: "claude" });
    assert.equal(remoteSessions.ok, true);
    assert.equal(remoteSessions.value[0].cwd, null);
    assert.equal(remoteSessions.value[0].send_allowed, false);

    const localSub = await bridgeA.subscribe({
      device_id: "local",
      type: "poll",
      agent: "claude",
      external_session_id: "same-sess-uuid",
      check_interval_seconds: 60,
    });
    const remoteSub = await bridgeA.subscribe({
      device_id: peerB.remote_device_id,
      type: "poll",
      agent: "claude",
      external_session_id: "same-sess-uuid",
      check_interval_seconds: 60,
    });
    assert.equal(localSub.ok, true);
    assert.equal(remoteSub.ok, true);
    assert.notEqual(localSub.subscription.id, remoteSub.subscription.id);

    // 5. 默认只读：尝试向 B 发送消息必须被 B 强拦截（rejected）
    const deniedSend = await relayA.call("send", {
      device_id: peerB.remote_device_id,
      agent: "claude",
      external_session_id: "11111111-1111-4111-8111-111111111111",
      request_id: "req-denied-1",
      content: "尝试越权发送",
    });
    assert.equal(deniedSend.ok, true);
    assert.equal(deniedSend.value.message.status, "rejected");
    assert.equal(stateB.sent.length, 0);

    // 6. B 显式开启发送权限后：跨机发送成功 + 标注远程来源 + 幂等防重 + 5分钟窗内/外 not_found 对账
    remoteB.host.updateGrant(grant.id, {
      permissions: { read: true, notify: true, send: true },
    });
    // 刷新 A 侧权限缓存
    await remoteA.configure({ action: "reconnect", peer_id: peerB.id });

    const okSend = await relayA.call("send", {
      device_id: peerB.remote_device_id,
      agent: "claude",
      external_session_id: "11111111-1111-4111-8111-111111111111",
      request_id: "req-cross-1",
      content: "请跑一遍全量测试",
    });
    assert.equal(okSend.ok, true);
    assert.equal(okSend.value.message.status, "sent");
    assert.equal(stateB.sent.length, 1);
    assert.match(stateB.sent[0].text, /远程设备/);

    // 跨机 unknown 对账：窗内返回 outside_replay_window=false，超过 5 分钟窗才为 true
    const inWindow = await remoteA.reconcileRemoteMessageStatus(peerB.remote_device_id, "missing-req", now() - 60_000);
    assert.equal(inWindow.found, false);
    assert.equal(inWindow.outside_replay_window, false);
    const outWindow = await remoteA.reconcileRemoteMessageStatus(peerB.remote_device_id, "missing-req", now() - 400_000);
    assert.equal(outWindow.found, false);
    assert.equal(outWindow.outside_replay_window, true);

    // 7. Outbox 扇出与两阶段 Pull/ACK 落入 A 侧桥梁
    remoteB.host.onLocalPush({
      event_id: "b-push-1",
      agent: "claude",
      external_session_id: "11111111-1111-4111-8111-111111111111",
      summary: "工作机单测全部通过",
      result: "completed",
      external_ref: "ref-push-1",
    });
    const pulledCount = await remoteA.pullOutboxOnce(storeA.remote.peers.get(peerB.id));
    assert.equal(pulledCount, 1);
    assert.ok(storeA.bridge.route("claude", "11111111-1111-4111-8111-111111111111", peerB.remote_device_id));
    // 再次拉取为 0（已 ACK 推进）
    assert.equal(await remoteA.pullOutboxOnce(storeA.remote.peers.get(peerB.id)), 0);

    // 8. 匿名高频探测触发匿名熔断，但不阻断已验签的合法设备 A！
    for (let i = 0; i < 25; i++) {
      await fetch(`${endpointB}/api/remote/v1/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    }
    const stillWorks = await remoteA.client.probe({ endpoint_url: endpointB, peer_id: peerB.id });
    assert.equal(stillWorks.reachable, true);

    // 9. B 关闭总闸：A 检查远程订阅暂停且不递增 consecutive_failures（不误杀订阅）
    await remoteB.host.stopGate();
    const checkWhileClosed = await bridgeA.check(remoteSub.subscription.id);
    assert.equal(checkWhileClosed.status, "device_unreachable");
    const subAfterClosed = storeA.subscriptions.get(remoteSub.subscription.id);
    assert.equal(subAfterClosed.status, "active");
    assert.equal(subAfterClosed.consecutive_failures, 0);

    // 10. B 重新开闸（新端口）→ 改地址双向验签无缝续接
    const gate2 = await remoteB.host.startGate({ listen_mode: "loopback", port: 0, ttl_seconds: 3600 });
    const endpointB2 = gate2.bound_addresses[0];
    const updatedPeer = await remoteA.configure({
      action: "update",
      peer_id: peerB.id,
      endpoint_url: endpointB2,
    });
    assert.equal(updatedPeer.peer.endpoint_url, endpointB2);
    assert.equal(updatedPeer.peer.endpoint_generation, 2);

    // 11. 防降级与本机 Skill 跨机开关门控验证
    const credFile = join(dirA, "notification-client.json");
    let liveCreds = null;
    const credVerifier = { verify: (t) => Boolean(liveCreds?.verify(t)) };
    pushServerA = createPushServer({
      port: 0,
      handler: async () => new Response("ok", { status: 202 }),
      routes: {
        ...createMessageRoutes({ relay: relayA, credentials: credVerifier }),
        ...createRemoteMessageRoutes({ relay: relayA, store: storeA, credentials: credVerifier }),
      },
    });
    const addrA = await pushServerA.start();
    liveCreds = createNotificationCredentialService({
      file: credFile,
      endpoint: `http://127.0.0.1:${addrA.port}/api/agent-relay/notifications`,
    });
    const ensured = liveCreds.ensure();
    // 默认关闭 allow_local_skill_relay：应被 403 拒绝
    await assert.rejects(
      () =>
        sendMessage(
          {
            device: "工作机B",
            external_session_id: "11111111-1111-4111-8111-111111111111",
            request_id: "skill-remote-1",
            content: "通过 Skill 发往工作机",
            omit_source: true,
          },
          { env: { DSH_AGENT_RELAY_CONFIG: credFile } },
        ),
      /HTTP 403/,
    );
    // 开启 allow_local_skill_relay 后成功投递到工作机 B
    await remoteA.configure({ action: "update", peer_id: peerB.id, allow_local_skill_relay: true });
    const skillSent = await sendMessage(
      {
        device: "工作机B",
        external_session_id: "11111111-1111-4111-8111-111111111111",
        request_id: "skill-remote-2",
        content: "通过 Skill 发往工作机",
        omit_source: true,
      },
      { env: { DSH_AGENT_RELAY_CONFIG: credFile } },
    );
    assert.equal(skillSent.status, "sent");
    assert.equal(stateB.sent.length, 2);

    // 混装旧版 0.4.0（仅挂旧 createMessageRoutes，无 /remote/*）：带 --device 必须 404 拒绝，绝不静默发给本机！
    legacyServer = createPushServer({
      port: 0,
      handler: async () => new Response("ok", { status: 202 }),
      routes: {
        ...createMessageRoutes({ relay: relayA, credentials: liveCreds }),
      },
    });
    const legacyAddr = await legacyServer.start();
    const legacyCredFile = join(dirA, "legacy-client.json");
    writeFileSync(
      legacyCredFile,
      JSON.stringify({
        format: 1,
        endpoint: `http://127.0.0.1:${legacyAddr.port}/api/agent-relay/notifications`,
        token: ensured.token,
      }),
    );
    await assert.rejects(
      () =>
        sendMessage(
          {
            device: "工作机B",
            external_session_id: "11111111-1111-4111-8111-111111111111",
            request_id: "legacy-should-404",
            content: "绝不能发给本机",
            omit_source: true,
          },
          { env: { DSH_AGENT_RELAY_CONFIG: legacyCredFile } },
        ),
      /不会静默回退到本机/,
    );
    assert.equal(stateA.sent.length, 0);

    // 12. B 撤销配对（保留公钥墓碑）→ A 收到签名 credential_revoked，立刻停重试并结束远程订阅
    remoteB.host.revokeGrant(grant.id);
    await assert.rejects(
      () =>
        remoteA.client.callPeerRpc(storeA.remote.peers.get(peerB.id), "device.ping", {}),
      (err) => err.code === "credential_revoked",
    );
    assert.equal(storeA.remote.peers.get(peerB.id).status, "credential_revoked");
    const endedRemoteSub = storeA.subscriptions.get(remoteSub.subscription.id);
    assert.equal(endedRemoteSub.status, "ended");
    assert.equal(endedRemoteSub.end_reason, "credential_revoked");
    // 本机同名订阅丝毫不受影响！
    assert.equal(storeA.subscriptions.get(localSub.subscription.id).status, "active");
  } finally {
    await legacyServer?.stop().catch(() => {});
    await pushServerA?.stop().catch(() => {});
    await remoteA.stop().catch(() => {});
    await remoteB.stop().catch(() => {});
    storeA.close();
    storeB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});
