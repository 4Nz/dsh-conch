import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import {
  NonceReplayGuard,
  buildRequestAad,
  computeCommitHash,
  computeSasCode,
  decryptPayload,
  deriveDirectionKeys,
  encryptPayload,
  generateEd25519KeyPair,
  generatePairingCode,
  generateX25519KeyPair,
  signEd25519,
  verifyEd25519,
} from "../../lib/services/remote/crypto.js";
import {
  detectHtmlProxyError,
  isPrivateOrTailscaleIp,
  validateOutboundEndpoint,
} from "../../lib/services/remote/network.js";

test("Ed25519 双向签名、Commit-Reveal 6 位 SAS 与 X25519 方向独立 AES-256-GCM 加密", () => {
  const aSign = generateEd25519KeyPair();
  const bSign = generateEd25519KeyPair();
  const aEph = generateX25519KeyPair();
  const bEph = generateX25519KeyPair();
  const code = generatePairingCode();
  assert.match(code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);

  const sig = signEd25519(aSign.privateKey, "hello-conch");
  assert.equal(verifyEd25519(aSign.publicKey, "hello-conch", sig), true);
  assert.equal(verifyEd25519(aSign.publicKey, "tampered", sig), false);
  assert.equal(verifyEd25519(bSign.publicKey, "hello-conch", sig), false);

  const commit = computeCommitHash({
    sign_public_key: aSign.publicKey,
    eph_public_key: aEph.publicKey,
    nonce_a: "na-1",
  });
  assert.equal(commit.length, 64);

  const sasA = computeSasCode({
    pairing_code: code,
    a_device_id: "dev-a",
    b_device_id: "dev-b",
    a_sign_public_key: aSign.publicKey,
    b_sign_public_key: bSign.publicKey,
    a_eph_public_key: aEph.publicKey,
    b_eph_public_key: bEph.publicKey,
    nonce_a: "na-1",
    nonce_b: "nb-1",
  });
  const sasB = computeSasCode({
    pairing_code: code.replace("-", "").toLowerCase(),
    a_device_id: "dev-a",
    b_device_id: "dev-b",
    a_sign_public_key: aSign.publicKey,
    b_sign_public_key: bSign.publicKey,
    a_eph_public_key: aEph.publicKey,
    b_eph_public_key: bEph.publicKey,
    nonce_a: "na-1",
    nonce_b: "nb-1",
  });
  assert.match(sasA, /^\d{6}$/);
  assert.equal(sasA, sasB);

  // 派生方向密钥：A 与 B 各自使用自己临时私钥与对端临时公钥应得到完全一致的 key_a2b / key_b2a
  const keysA = deriveDirectionKeys({
    my_eph_private_key: aEph.privateKey,
    peer_eph_public_key: bEph.publicKey,
    a_device_id: "dev-a",
    b_device_id: "dev-b",
    grant_generation: 1,
    nonce_a: "na-1",
    nonce_b: "nb-1",
  });
  const keysB = deriveDirectionKeys({
    my_eph_private_key: bEph.privateKey,
    peer_eph_public_key: aEph.publicKey,
    a_device_id: "dev-a",
    b_device_id: "dev-b",
    grant_generation: 1,
    nonce_a: "na-1",
    nonce_b: "nb-1",
  });
  assert.deepEqual(keysA, keysB);
  assert.notEqual(keysA.key_a2b, keysA.key_b2a);

  const aad = buildRequestAad({
    peer_device_id: "dev-a",
    target_device_id: "dev-b",
    grant_generation: 1,
    timestamp: 1000,
    nonce: "n1",
  });
  const env = encryptPayload(keysA.key_a2b, { action: "sessions.list", secret: "中文测试" }, aad);
  assert.equal(JSON.stringify(env).includes("sessions.list"), false);
  assert.deepEqual(decryptPayload(keysB.key_a2b, env, aad), {
    action: "sessions.list",
    secret: "中文测试",
  });
  // 跨设备或改 AAD 解密必须失败
  const wrongAad = buildRequestAad({
    peer_device_id: "dev-a",
    target_device_id: "dev-c",
    grant_generation: 1,
    timestamp: 1000,
    nonce: "n1",
  });
  assert.throws(() => decryptPayload(keysB.key_a2b, env, wrongAad));
});

test("NonceReplayGuard 拒绝过期时间窗、重复 nonce 与早于重启时间的旧请求", () => {
  const boot = 1_000_000;
  const guard = new NonceReplayGuard({ bootEpochMs: boot, maxEntries: 3 });
  assert.equal(guard.checkAndRemember("a", "n1", boot + 1000, boot + 1000).ok, true);
  // 重放同 nonce 拒收
  const dup = guard.checkAndRemember("a", "n1", boot + 1000, boot + 1500);
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.reason, "nonce_reused");
  // 早于 bootEpochMs（模拟重启后 5 分钟内重放）拒收
  const preBoot = guard.checkAndRemember("a", "n-old", boot - 10_000, boot + 1000);
  assert.equal(preBoot.ok, false);
  if (!preBoot.ok) assert.equal(preBoot.reason, "before_boot_epoch");
  // 超过 ±5 分钟窗拒收
  const stale = guard.checkAndRemember("a", "n-stale", boot + 400_000, boot + 1000);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.reason, "timestamp_out_of_window");
});

test("出站端点安全策略：公网明文 HTTP 与 DNS 重绑定拒绝，私网/Tailscale 放行，识别 ERR_NGROK", async () => {
  assert.equal(isPrivateOrTailscaleIp("127.0.0.1"), true);
  assert.equal(isPrivateOrTailscaleIp("192.168.1.25"), true);
  assert.equal(isPrivateOrTailscaleIp("10.0.0.8"), true);
  assert.equal(isPrivateOrTailscaleIp("100.64.12.34"), true);
  assert.equal(isPrivateOrTailscaleIp("8.8.8.8"), false);

  await assert.rejects(
    () => validateOutboundEndpoint("http://8.8.8.8:37422"),
    (err) => err.code === "tls_required",
  );
  // DNS 重绑定：域名同时解析出私网和公网 IP 时必须拒绝
  await assert.rejects(
    () =>
      validateOutboundEndpoint("http://rebind.example:37422", {
        lookupFn: async () => ["192.168.1.2", "1.1.1.1"],
      }),
    (err) => err.code === "tls_required",
  );
  const lan = await validateOutboundEndpoint("http://work.local:37422", {
    lookupFn: async () => ["100.64.1.9"],
  });
  assert.equal(lan.resolvedIp, "100.64.1.9");
  const httpsRes = await validateOutboundEndpoint("https://demo.ngrok-free.app");
  assert.equal(httpsRes.protocol, "https:");

  assert.equal(
    detectHtmlProxyError("text/html", "<html>ERR_NGROK_8012 tunnel failed</html>")?.code,
    "gate_closed_or_tunnel_down",
  );
  assert.equal(
    detectHtmlProxyError("text/html", "<!doctype html><title>SSO Login</title>")?.code,
    "wrong_service",
  );
  assert.equal(detectHtmlProxyError("application/json", "{}"), null);
});

test("Outbox 多主控独立连续 seq、白名单过滤、非 local 来源防回环与 gap 检测", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-outbox-"));
  const store = openRelayStore({ dataDir });
  try {
    const g1 = store.remote.grants.createOrResetPending({
      peer_device_id: "dev-a1",
      peer_name: "主控1",
      peer_sign_public_key: "pk1",
      key_fingerprint: "fp1",
      permissions: { read: true, notify: true, send: false },
      session_scope: "all",
      now: 100,
    });
    store.remote.grants.activate(g1.id, 1, 101);
    const g2 = store.remote.grants.createOrResetPending({
      peer_device_id: "dev-a2",
      peer_name: "主控2",
      peer_sign_public_key: "pk2",
      key_fingerprint: "fp2",
      permissions: { read: true, notify: true, send: false },
      session_scope: "allowlist",
      session_allowlist: ["sess-allowed"],
      now: 100,
    });
    store.remote.grants.activate(g2.id, 1, 101);

    // 非 local 来源（远端回流）绝不写入 Outbox，从根源防回环
    assert.equal(
      store.remote.outbox.fanout({
        event_id: "evt-loop",
        origin_device_id: "dev-a1",
        agent: "claude",
        external_session_id: "sess-allowed",
        summary: "回环消息",
        result: "completed",
        now: 200,
      }),
      0,
    );

    // 写入 2 条通知：一条不在 g2 白名单，一条在白名单
    assert.equal(
      store.remote.outbox.fanout({
        event_id: "evt-1",
        agent: "claude",
        external_session_id: "sess-private",
        summary: "白名单外",
        result: "completed",
        now: 201,
      }),
      1,
    );
    assert.equal(
      store.remote.outbox.fanout({
        event_id: "evt-2",
        agent: "claude",
        external_session_id: "sess-allowed",
        summary: "白名单内",
        result: "completed",
        now: 202,
      }),
      2,
    );

    // g1 看到连续 seq=1,2；g2 只看到白名单内且 seq=1（连续不跳号！）
    const p1 = store.remote.outbox.pull(g1.id, { after_seq: 0, now: 300 });
    assert.deepEqual(p1.items.map((i) => [i.seq, i.event_id]), [
      [1, "evt-1"],
      [2, "evt-2"],
    ]);
    const p2 = store.remote.outbox.pull(g2.id, { after_seq: 0, now: 300 });
    assert.deepEqual(p2.items.map((i) => [i.seq, i.event_id]), [[1, "evt-2"]]);

    // 拉取不推进游标，ACK 后才推进并删除已确认条目
    const p1Again = store.remote.outbox.pull(g1.id, { after_seq: 0, now: 301 });
    assert.equal(p1Again.items.length, 2);
    store.remote.outbox.ack(g1.id, { epoch: p1.epoch, ack_seq: 2, now: 302 });
    assert.equal(store.remote.outbox.pull(g1.id, { after_seq: 2, now: 303 }).items.length, 0);
    // g2 不受 g1 ACK 影响
    assert.equal(store.remote.outbox.pull(g2.id, { after_seq: 0, now: 303 }).items.length, 1);

    // epoch 不匹配时触发 gap_detected 并安全恢复
    const gapRes = store.remote.outbox.pull(g2.id, {
      after_seq: 99,
      epoch: "stale-epoch",
      now: 304,
    });
    assert.equal(gapRes.gap_detected, true);
    assert.equal(gapRes.items.length, 1);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
