import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { AdapterRegistry } from "../../adapters/registry.js";
import type {
  Agent,
  RelayStore,
  RemoteGrant,
  RemotePermissions,
  RemoteSessionScope,
  Result,
} from "../../storage/index.js";
import { cursor } from "../checks.js";
import {
  NonceReplayGuard,
  REMOTE_PROTOCOL_VERSION,
  buildRequestAad,
  buildRequestCanonical,
  buildResponseAad,
  buildResponseCanonical,
  computeCommitHash,
  computePairTranscript,
  computeSasCode,
  decryptPayload,
  deriveDirectionKeys,
  encryptPayload,
  generatePairingCode,
  generateX25519KeyPair,
  normalizePairingCode,
  publicKeyFingerprint,
  randomNonceBase64Url,
  sha256Hex,
  signEd25519,
  timingSafeHexEqual,
  verifyEd25519,
} from "./crypto.js";
import { listNetworkInterfaces, type ListenMode } from "./network.js";
import {
  MAX_ENCRYPTED_REQUEST_BYTES,
  MAX_PAIR_REQUEST_BYTES,
  MAX_PLAINTEXT_RESPONSE_BYTES,
  RemoteProtocolError,
  isPlainObject,
  validateEncryptedEnvelope,
  validateNonEmptyString,
  validateRemoteAgentId,
  validateRemoteSendContent,
  validateRpcRequest,
} from "./protocol.js";
import type {
  createDeviceIdentityStore,
  createSecretKeyringStore,
} from "./secrets.js";

const DEFAULT_REMOTE_PORT = Number(process.env.DSH_AGENT_RELAY_REMOTE_PORT ?? 37422);
const PAIRING_WINDOW_MS = 5 * 60 * 1000;
const PAIRING_CLAIM_WINDOW_MS = 90 * 1000;
const PAIRING_MAX_FAILURES = 5;
const PAIRING_COOLDOWN_MS = 60 * 1000;
const ANON_CIRCUIT_WINDOW_MS = 5 * 60 * 1000;
const ANON_CIRCUIT_THRESHOLD = 20;
const ANON_COOLDOWN_MS = 60 * 1000;
const MAX_PEER_CONCURRENCY = 4;
const MAX_PEER_PER_MINUTE = 120;

interface ActivePairingCode {
  code: string;
  normalized: string;
  created_at: number;
  expires_at: number;
  failures: number;
  accepting_new: boolean;
}

interface PendingPairSession {
  pair_request_id: string;
  pairing_code: string;
  peer_device_id: string;
  peer_name: string;
  commit_hash: string;
  poll_secret_hash: string;
  eph_b_public_key: string;
  eph_b_private_key: string;
  nonce_b: string;
  // reveal 阶段填充
  peer_sign_public_key?: string;
  peer_eph_public_key?: string;
  nonce_a?: string;
  sas_code?: string;
  status: "committed" | "waiting_approval" | "approved" | "rejected" | "expired";
  grant_id?: string;
  grant_generation?: number;
  approved_permissions?: RemotePermissions;
  approval_signature?: string;
  created_at: number;
  claim_expires_at?: number;
}

export interface RemoteHostOptions {
  store: RelayStore;
  adapters: AdapterRegistry;
  identity: ReturnType<typeof createDeviceIdentityStore>;
  grantSecrets: ReturnType<typeof createSecretKeyringStore>;
  port?: number;
  now?: () => number;
  log?: (message: string) => void;
}

export interface RemoteGateStartOptions {
  listen_mode?: ListenMode;
  interfaces?: string[];
  confirm_all_interfaces?: boolean;
  ttl_seconds?: number | null; // null = 手动关闭（需 confirm_manual_ttl=true）
  confirm_manual_ttl?: boolean;
  idle_timeout_seconds?: number | null; // 默认 7200 秒（2 小时），null 关闭闲置休眠
  port?: number;
}

export function createRemoteHostServer(options: RemoteHostOptions) {
  const { store, adapters, identity, grantSecrets } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});

  let servers: { host: string; server: http.Server; port: number }[] = [];
  let closing = false;
  let listenMode: ListenMode = "loopback";
  let boundAddresses: string[] = [];
  let gateStartedAt: number | null = null;
  let gateExpiresAt: number | null = null;
  let idleTimeoutMs: number | null = 2 * 3600 * 1000;
  let lastBusinessActivityAt: number | null = null;
  let gateTimer: NodeJS.Timeout | null = null;
  let replayGuard = new NonceReplayGuard({ bootEpochMs: now() });

  let activeCode: ActivePairingCode | null = null;
  let pairingCooldownUntil = 0;
  let lastPairingInvalidatedReason: string | null = null;
  const pendingPairs = new Map<string, PendingPairSession>();

  // 匿名/未验签失败熔断器（与已认证设备物理隔离）
  const anonFailureTimestamps: number[] = [];
  let anonCooldownUntil = 0;

  // 已认证单设备并发与速率计数
  const peerInflight = new Map<string, number>();
  const peerMinuteWindow = new Map<string, number[]>();

  function audit(
    eventType: string,
    result: string,
    peerDeviceId: string | null = null,
    detailCode: string | null = null,
  ) {
    try {
      store.remote.audit.append({
        event_type: eventType,
        peer_device_id: peerDeviceId,
        result,
        detail_code: detailCode,
        now: now(),
      });
    } catch {
      /* 审计写入异常不阻断主流程。 */
    }
  }

  function recordAnonFailure(detailCode: string, peerDeviceId: string | null = null) {
    const t = now();
    anonFailureTimestamps.push(t);
    while (anonFailureTimestamps.length > 0 && anonFailureTimestamps[0]! < t - ANON_CIRCUIT_WINDOW_MS) {
      anonFailureTimestamps.shift();
    }
    if (anonFailureTimestamps.length >= ANON_CIRCUIT_THRESHOLD && t >= anonCooldownUntil) {
      anonCooldownUntil = t + ANON_COOLDOWN_MS;
      audit("anon_circuit_breaker", "tripped", peerDeviceId, detailCode);
    }
  }

  function isAnonCooledDown(): boolean {
    return now() < anonCooldownUntil;
  }

  function sendEmpty404(res: http.ServerResponse) {
    res.statusCode = 404;
    res.end();
  }

  function sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ) {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("content-length", String(body.length));
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
    }
    res.end(body);
  }

  function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          reject(new RemoteProtocolError("payload_too_large", "请求体超过大小上限"));
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", (err) => reject(err));
    });
  }

  function sendSignedPlainError(input: {
    res: http.ServerResponse;
    httpStatus: number;
    peerDeviceId: string;
    grantGeneration: number;
    reqNonce: string;
    code: string;
    message: string;
    retryable: boolean;
    serverTimeMs?: number;
  }) {
    const self = identity.ensure();
    const payload = {
      ok: false,
      protocol_version: REMOTE_PROTOCOL_VERSION,
      error: {
        code: input.code,
        message: input.message,
        retryable: input.retryable,
        ...(input.serverTimeMs !== undefined ? { server_time_ms: input.serverTimeMs } : {}),
      },
    };
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const sig = signEd25519(
      self.sign_private_key,
      buildResponseCanonical({
        method: "POST",
        path: "/api/remote/v1/rpc",
        responder_device_id: self.device_id,
        peer_device_id: input.peerDeviceId,
        grant_generation: input.grantGeneration,
        req_nonce: input.reqNonce,
        http_status: input.httpStatus,
        body_sha256: sha256Hex(raw),
      }),
    );
    input.res.statusCode = input.httpStatus;
    input.res.setHeader("content-type", "application/json; charset=utf-8");
    input.res.setHeader("content-length", String(raw.length));
    input.res.setHeader("x-conch-protocol", String(REMOTE_PROTOCOL_VERSION));
    input.res.setHeader("x-conch-signature", sig);
    input.res.end(raw);
  }

  function sendEncryptedRpcResponse(input: {
    res: http.ServerResponse;
    httpStatus: number;
    grant: RemoteGrant;
    keyB2A: string;
    reqNonce: string;
    payload: unknown;
  }) {
    const self = identity.ensure();
    const plainJson = JSON.stringify(input.payload);
    if (Buffer.byteLength(plainJson, "utf8") > MAX_PLAINTEXT_RESPONSE_BYTES) {
      return sendEncryptedRpcResponse({
        ...input,
        httpStatus: 200,
        payload: {
          ok: false,
          protocol_version: REMOTE_PROTOCOL_VERSION,
          error: {
            code: "payload_too_large",
            message: "响应明文超过 1MB 上限，请缩小分页后重试",
            retryable: false,
          },
        },
      });
    }
    const aad = buildResponseAad({
      responder_device_id: self.device_id,
      peer_device_id: input.grant.peer_device_id,
      grant_generation: input.grant.grant_generation,
      req_nonce: input.reqNonce,
      http_status: input.httpStatus,
    });
    const envelope = encryptPayload(input.keyB2A, input.payload, aad);
    const raw = Buffer.from(JSON.stringify(envelope), "utf8");
    const sig = signEd25519(
      self.sign_private_key,
      buildResponseCanonical({
        method: "POST",
        path: "/api/remote/v1/rpc",
        responder_device_id: self.device_id,
        peer_device_id: input.grant.peer_device_id,
        grant_generation: input.grant.grant_generation,
        req_nonce: input.reqNonce,
        http_status: input.httpStatus,
        body_sha256: sha256Hex(raw),
      }),
    );
    input.res.statusCode = input.httpStatus;
    input.res.setHeader("content-type", "application/json; charset=utf-8");
    input.res.setHeader("content-length", String(raw.length));
    input.res.setHeader("x-conch-protocol", String(REMOTE_PROTOCOL_VERSION));
    input.res.setHeader("x-conch-signature", sig);
    input.res.end(raw);
  }

  function cleanupExpiredPairingState() {
    const t = now();
    if (activeCode && t >= activeCode.expires_at) {
      activeCode = null;
    }
    for (const [id, session] of pendingPairs) {
      const expired =
        (session.status === "approved" && session.claim_expires_at && t >= session.claim_expires_at) ||
        (session.status !== "approved" && t - session.created_at > PAIRING_WINDOW_MS + 30_000);
      if (expired) {
        pendingPairs.delete(id);
      }
    }
    const staleGrants = store.remote.grants.cleanupExpiredPending(t - PAIRING_CLAIM_WINDOW_MS);
    for (const g of staleGrants) {
      grantSecrets.delete(g.id);
      audit("pair_pending_expired", "cleaned", g.peer_device_id, "claim_timeout");
    }
  }

  function checkSessionAllowed(grant: RemoteGrant, sessionId: string): boolean {
    if (grant.session_scope === "all") return true;
    return grant.session_allowlist.includes(sessionId);
  }

  function checkPeerRateLimit(peerDeviceId: string): boolean {
    const t = now();
    const list = peerMinuteWindow.get(peerDeviceId) ?? [];
    const recent = list.filter((ts) => ts >= t - 60_000);
    if (recent.length >= MAX_PEER_PER_MINUTE) {
      peerMinuteWindow.set(peerDeviceId, recent);
      return false;
    }
    recent.push(t);
    peerMinuteWindow.set(peerDeviceId, recent);
    return true;
  }

  async function handlePairCommit(req: http.IncomingMessage, res: http.ServerResponse) {
    cleanupExpiredPairingState();
    if (isAnonCooledDown() || !activeCode || !activeCode.accepting_new) {
      recordAnonFailure("pair_window_closed");
      sendEmpty404(res);
      return;
    }
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req, MAX_PAIR_REQUEST_BYTES);
      const parsed = JSON.parse(raw.toString("utf8"));
      if (!isPlainObject(parsed)) throw new Error();
      body = parsed;
    } catch {
      recordAnonFailure("pair_invalid_json");
      sendEmpty404(res);
      return;
    }
    const code = typeof body.pairing_code === "string" ? normalizePairingCode(body.pairing_code) : "";
    if (!code || !timingSafeHexEqual(code, activeCode.normalized)) {
      activeCode.failures += 1;
      recordAnonFailure("pair_bad_code");
      audit("pair_commit", "failed", typeof body.peer_device_id === "string" ? body.peer_device_id : null, "bad_code");
      if (activeCode.failures >= PAIRING_MAX_FAILURES) {
        activeCode = null;
        pairingCooldownUntil = now() + PAIRING_COOLDOWN_MS;
        lastPairingInvalidatedReason = "配对码连续输入错误 5 次，已自动作废并进入 60 秒冷却";
        audit("pair_code_invalidated", "locked", null, "max_failures");
      }
      sendEmpty404(res);
      return;
    }
    const peerDeviceId = typeof body.peer_device_id === "string" ? body.peer_device_id.trim() : "";
    const peerName = typeof body.peer_name === "string" ? body.peer_name.trim().slice(0, 100) : "";
    const commitHash = typeof body.commit_hash === "string" ? body.commit_hash.trim() : "";
    const pollSecretHash = typeof body.poll_secret_hash === "string" ? body.poll_secret_hash.trim() : "";
    const self = identity.ensure();
    if (
      !peerDeviceId ||
      peerDeviceId === "local" ||
      peerDeviceId === self.device_id ||
      !peerName ||
      !/^[0-9a-f]{64}$/.test(commitHash) ||
      !/^[0-9a-f]{64}$/.test(pollSecretHash)
    ) {
      sendJson(res, 400, {
        ok: false,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        error: { code: "invalid_payload", message: "配对提交参数无效", retryable: false },
      });
      return;
    }
    const activeCount = store.remote.grants.list().length;
    const existingGrant = store.remote.grants.getByPeerDeviceId(peerDeviceId);
    if (!existingGrant && activeCount >= 5) {
      sendJson(res, 409, {
        ok: false,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        error: { code: "grant_limit_reached", message: "目标机最多授权 5 台主控设备", retryable: false },
      });
      return;
    }
    const ephB = generateX25519KeyPair();
    const nonceB = randomNonceBase64Url(16);
    const pairRequestId = `pair-${randomUUID()}`;
    pendingPairs.set(pairRequestId, {
      pair_request_id: pairRequestId,
      pairing_code: activeCode.code,
      peer_device_id: peerDeviceId,
      peer_name: peerName,
      commit_hash: commitHash,
      poll_secret_hash: pollSecretHash,
      eph_b_public_key: ephB.publicKey,
      eph_b_private_key: ephB.privateKey,
      nonce_b: nonceB,
      status: "committed",
      created_at: now(),
    });
    audit("pair_commit", "accepted", peerDeviceId, null);
    sendJson(res, 200, {
      ok: true,
      protocol_version: REMOTE_PROTOCOL_VERSION,
      data: {
        pair_request_id: pairRequestId,
        device_id: self.device_id,
        device_name: self.device_name,
        sign_public_key: self.sign_public_key,
        eph_public_key: ephB.publicKey,
        nonce_b: nonceB,
      },
    });
  }

  async function handlePairReveal(req: http.IncomingMessage, res: http.ServerResponse) {
    cleanupExpiredPairingState();
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req, MAX_PAIR_REQUEST_BYTES);
      const parsed = JSON.parse(raw.toString("utf8"));
      if (!isPlainObject(parsed)) throw new Error();
      body = parsed;
    } catch {
      sendEmpty404(res);
      return;
    }
    const pairRequestId = typeof body.pair_request_id === "string" ? body.pair_request_id : "";
    const pollSecret = typeof body.poll_secret === "string" ? body.poll_secret : "";
    const session = pendingPairs.get(pairRequestId);
    if (!session || !pollSecret || !timingSafeHexEqual(sha256Hex(pollSecret), session.poll_secret_hash)) {
      recordAnonFailure("pair_reveal_auth");
      sendEmpty404(res);
      return;
    }
    if (session.status === "waiting_approval") {
      sendJson(res, 200, {
        ok: true,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        data: { status: "waiting_approval" },
      });
      return;
    }
    if (session.status !== "committed") {
      sendJson(res, 409, {
        ok: false,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        error: { code: "pairing_expired", message: "配对状态已变更", retryable: false },
      });
      return;
    }
    const signPublicKey = typeof body.sign_public_key === "string" ? body.sign_public_key : "";
    const ephPublicKey = typeof body.eph_public_key === "string" ? body.eph_public_key : "";
    const nonceA = typeof body.nonce_a === "string" ? body.nonce_a : "";
    const signature = typeof body.signature === "string" ? body.signature : "";
    const actualCommit = computeCommitHash({
      sign_public_key: signPublicKey,
      eph_public_key: ephPublicKey,
      nonce_a: nonceA,
    });
    if (!timingSafeHexEqual(actualCommit, session.commit_hash)) {
      pendingPairs.delete(pairRequestId);
      audit("pair_reveal", "failed", session.peer_device_id, "commit_mismatch");
      sendJson(res, 400, {
        ok: false,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        error: { code: "invalid_payload", message: "承诺哈希校验失败", retryable: false },
      });
      return;
    }
    const self = identity.ensure();
    const transcript = computePairTranscript({
      pair_request_id: pairRequestId,
      a_device_id: session.peer_device_id,
      b_device_id: self.device_id,
      a_sign_public_key: signPublicKey,
      b_sign_public_key: self.sign_public_key,
      a_eph_public_key: ephPublicKey,
      b_eph_public_key: session.eph_b_public_key,
      nonce_a: nonceA,
      nonce_b: session.nonce_b,
    });
    if (!verifyEd25519(signPublicKey, transcript, signature)) {
      pendingPairs.delete(pairRequestId);
      audit("pair_reveal", "failed", session.peer_device_id, "signature_invalid");
      sendJson(res, 401, {
        ok: false,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        error: { code: "signature_invalid", message: "配对请求签名校验失败", retryable: false },
      });
      return;
    }
    session.peer_sign_public_key = signPublicKey;
    session.peer_eph_public_key = ephPublicKey;
    session.nonce_a = nonceA;
    session.sas_code = computeSasCode({
      pairing_code: session.pairing_code,
      a_device_id: session.peer_device_id,
      b_device_id: self.device_id,
      a_sign_public_key: signPublicKey,
      b_sign_public_key: self.sign_public_key,
      a_eph_public_key: ephPublicKey,
      b_eph_public_key: session.eph_b_public_key,
      nonce_a: nonceA,
      nonce_b: session.nonce_b,
    });
    session.status = "waiting_approval";
    audit("pair_reveal", "waiting_approval", session.peer_device_id, null);
    sendJson(res, 200, {
      ok: true,
      protocol_version: REMOTE_PROTOCOL_VERSION,
      data: { status: "waiting_approval" },
    });
  }

  async function handlePairPoll(req: http.IncomingMessage, res: http.ServerResponse) {
    cleanupExpiredPairingState();
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req, MAX_PAIR_REQUEST_BYTES);
      const parsed = JSON.parse(raw.toString("utf8"));
      if (!isPlainObject(parsed)) throw new Error();
      body = parsed;
    } catch {
      sendEmpty404(res);
      return;
    }
    const pairRequestId = typeof body.pair_request_id === "string" ? body.pair_request_id : "";
    const pollSecret = typeof body.poll_secret === "string" ? body.poll_secret : "";
    const session = pendingPairs.get(pairRequestId);
    if (!session || !pollSecret || !timingSafeHexEqual(sha256Hex(pollSecret), session.poll_secret_hash)) {
      recordAnonFailure("pair_poll_auth");
      sendEmpty404(res);
      return;
    }
    if (session.status === "waiting_approval" || session.status === "committed") {
      sendJson(res, 200, {
        ok: true,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        data: { status: "waiting_approval" },
      });
      return;
    }
    if (session.status === "rejected") {
      pendingPairs.delete(pairRequestId);
      sendJson(res, 200, {
        ok: true,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        data: { status: "rejected" },
      });
      return;
    }
    if (session.status === "approved") {
      sendJson(res, 200, {
        ok: true,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        data: {
          status: "approved",
          grant_generation: session.grant_generation,
          permissions: session.approved_permissions,
          agents: adapters.ids(),
          signature: session.approval_signature,
        },
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      protocol_version: REMOTE_PROTOCOL_VERSION,
      data: { status: "expired" },
    });
  }

  async function dispatchRpcAction(
    grant: RemoteGrant,
    action: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const self = identity.ensure();
    if (action === "pair.confirm") {
      const gen = typeof params.grant_generation === "number" ? params.grant_generation : 0;
      const activated = store.remote.grants.activate(grant.id, gen, now());
      if (!activated) {
        throw new RemoteProtocolError("credential_revoked", "配对确认失败或授权已过期");
      }
      for (const [reqId, pending] of pendingPairs) {
        if (pending.grant_id === grant.id) pendingPairs.delete(reqId);
      }
      audit("pair_confirmed", "active", grant.peer_device_id, null);
      return {
        activated: true,
        device_id: self.device_id,
        device_name: self.device_name,
        grant_generation: activated.grant_generation,
        permissions: activated.permissions,
        agents: adapters.ids(),
      };
    }

    if (grant.status !== "active") {
      throw new RemoteProtocolError("credential_revoked", "设备授权尚未激活或已撤销");
    }

    if (action === "device.ping") {
      // 注意：device.ping 仅验活，不重置 B 侧闲置关闭计时！
      store.remote.grants.touchSeen(grant.id, now());
      return {
        device_id: self.device_id,
        device_name: self.device_name,
        plugin_version: "0.4.0",
        grant_generation: grant.grant_generation,
        permissions: grant.permissions,
        agents: adapters.ids(),
        server_time_ms: now(),
        gate_expires_at: gateExpiresAt,
      };
    }

    // 真实业务操作重置闲置计时与最后活跃时间
    lastBusinessActivityAt = now();
    store.remote.grants.touchSeen(grant.id, lastBusinessActivityAt);

    if (action === "sessions.list") {
      if (!grant.permissions.read) {
        throw new RemoteProtocolError("permission_denied", "对方未授予读取会话权限");
      }
      const agentId = validateRemoteAgentId(params.agent) as Agent;
      if (!adapters.has(agentId)) {
        throw new RemoteProtocolError("invalid_payload", `目标机不支持 Agent：${agentId}`);
      }
      const adapter = adapters.get(agentId);
      if (!adapter.capabilities().listSessions) {
        throw new RemoteProtocolError("permission_denied", `${agentId} 不支持列出会话`);
      }
      const limit =
        typeof params.limit === "number" && Number.isSafeInteger(params.limit)
          ? Math.min(Math.max(1, params.limit), 50)
          : 50;
      const all = await adapter.listSessions({ limit: grant.session_scope === "allowlist" ? 500 : limit });
      const filtered = all
        .filter((s) => checkSessionAllowed(grant, s.id))
        .slice(0, limit)
        .map((s) => ({
          ...s,
          cwd: grant.mask_cwd ? null : s.cwd,
          send_allowed: grant.permissions.send ? s.send_allowed : false,
          send_reason: grant.permissions.send
            ? s.send_reason
            : "目标机未授予发送消息权限（当前仅只读）",
        }));
      return { items: filtered, next_cursor: null };
    }

    if (action === "sessions.resolve") {
      if (!grant.permissions.read) {
        throw new RemoteProtocolError("permission_denied", "对方未授予读取会话权限");
      }
      const agentId = validateRemoteAgentId(params.agent) as Agent;
      const sessionName = validateNonEmptyString(params.session_name, "session_name").trim();
      if (!adapters.has(agentId)) {
        throw new RemoteProtocolError("invalid_payload", `目标机不支持 Agent：${agentId}`);
      }
      const adapter = adapters.get(agentId);
      if (!adapter.capabilities().listSessions) {
        throw new RemoteProtocolError("permission_denied", `${agentId} 不支持查找会话`);
      }
      const all = await adapter.listSessions({ limit: 1000 });
      const allowed = all.filter((s) => checkSessionAllowed(grant, s.id));
      const candidates = [
        ...new Map(
          allowed
            .filter((s) => s.title?.trim() === sessionName)
            .map((s) => [s.id, s]),
        ).values(),
      ].map(({ id, title, cwd, last_activity_at }) => ({
        id,
        title,
        cwd: grant.mask_cwd ? null : cwd,
        last_activity_at,
      }));
      return {
        agent: agentId,
        status:
          all.length >= 1000
            ? "incomplete"
            : candidates.length === 1
              ? "unique"
              : candidates.length > 1
                ? "ambiguous"
                : "not_found",
        candidates,
      };
    }

    if (action === "sessions.snapshot") {
      if (!grant.permissions.read) {
        throw new RemoteProtocolError("permission_denied", "对方未授予读取会话权限");
      }
      const agentId = validateRemoteAgentId(params.agent) as Agent;
      const externalId = validateNonEmptyString(params.external_session_id, "external_session_id");
      if (!checkSessionAllowed(grant, externalId)) {
        throw new RemoteProtocolError("session_not_authorized", "该会话不在对方授权白名单内");
      }
      if (!adapters.has(agentId)) {
        throw new RemoteProtocolError("invalid_payload", `目标机不支持 Agent：${agentId}`);
      }
      const adapter = adapters.get(agentId);
      const baseline = params.baseline ? cursor(params.baseline as never) : null;
      const snap = await adapter.snapshot(externalId, baseline, {
        fresh: params.fresh === true,
      });
      return {
        ...snap,
        cwd: grant.mask_cwd ? null : snap.cwd,
        send_allowed: grant.permissions.send ? snap.send_allowed : false,
        send_reason: grant.permissions.send
          ? snap.send_reason
          : "目标机未授予发送消息权限（当前仅只读）",
      };
    }

    if (action === "sessions.incremental") {
      if (!grant.permissions.read) {
        throw new RemoteProtocolError("permission_denied", "对方未授予读取进度权限");
      }
      const agentId = validateRemoteAgentId(params.agent) as Agent;
      const externalId = validateNonEmptyString(params.external_session_id, "external_session_id");
      if (!checkSessionAllowed(grant, externalId)) {
        throw new RemoteProtocolError("session_not_authorized", "该会话不在对方授权白名单内");
      }
      if (!adapters.has(agentId)) {
        throw new RemoteProtocolError("invalid_payload", `目标机不支持 Agent：${agentId}`);
      }
      const adapter = adapters.get(agentId);
      if (!adapter.incremental) {
        throw new RemoteProtocolError("permission_denied", `${agentId} 不支持增量读取`);
      }
      const baseline = params.baseline ? cursor(params.baseline as never) : null;
      return await adapter.incremental(externalId, baseline);
    }

    if (action === "message.send") {
      if (!grant.permissions.send) {
        audit("remote_send", "denied", grant.peer_device_id, "permission_denied");
        throw new RemoteProtocolError("permission_denied", "目标机未授予发送消息权限（默认只读）");
      }
      const requestId = validateNonEmptyString(params.request_id, "request_id", 200);
      const agentId = validateRemoteAgentId(params.agent) as Agent;
      const externalId = validateNonEmptyString(params.external_session_id, "external_session_id");
      const content = validateRemoteSendContent(params.content);
      const deepThink = params.deep_think === true;
      if (deepThink && agentId !== "doubao") {
        throw new RemoteProtocolError("invalid_payload", "仅 doubao 支持 deep_think");
      }
      if (!checkSessionAllowed(grant, externalId)) {
        audit("remote_send", "denied", grant.peer_device_id, "session_not_authorized");
        throw new RemoteProtocolError("session_not_authorized", "该会话不在对方授权白名单内");
      }
      const contentHash = createHash("sha256").update(content, "utf8").digest("hex");
      const { record, created } = store.remote.inbound.recordStart({
        peer_device_id: grant.peer_device_id,
        request_id: requestId,
        agent: agentId,
        external_session_id: externalId,
        content_hash: contentHash,
        now: now(),
      });
      if (!created) {
        if (
          record.agent !== agentId ||
          record.external_session_id !== externalId ||
          record.content_hash !== contentHash
        ) {
          throw new RemoteProtocolError("invalid_payload", "request_id 已用于不同目标或内容");
        }
        return {
          accepted: true,
          duplicate: true,
          status: record.status,
          external_ref: record.external_ref,
          error: record.error,
          acked_at: record.acked_at,
          ack_summary: record.ack_summary,
        };
      }
      if (!adapters.has(agentId)) {
        store.remote.inbound.updateResult(grant.peer_device_id, requestId, {
          status: "rejected",
          error: `目标机不支持 Agent：${agentId}`,
          now: now(),
        });
        return {
          accepted: true,
          duplicate: false,
          status: "rejected",
          external_ref: null,
          error: `目标机不支持 Agent：${agentId}`,
          acked_at: null,
          ack_summary: null,
        };
      }
      const adapter = adapters.get(agentId);
      // 交接 Adapter 前二次复核授权与会话白名单（防止撤权竞态）。
      const latestGrant = store.remote.grants.get(grant.id);
      if (
        !latestGrant ||
        latestGrant.status !== "active" ||
        !latestGrant.permissions.send ||
        !checkSessionAllowed(latestGrant, externalId)
      ) {
        store.remote.inbound.updateResult(grant.peer_device_id, requestId, {
          status: "rejected",
          error: "发送交接前权限已被撤销或收窄",
          now: now(),
        });
        audit("remote_send", "revoked_before_handoff", grant.peer_device_id, "permission_denied");
        throw new RemoteProtocolError("permission_denied", "发送交接前权限已被撤销或收窄");
      }
      // 标注远程来源，避免外部远程正文被混淆为本机终端本人直接输入。
      const taggedContent =
        agentId === "claude"
          ? `[远程设备 ${grant.peer_name} (${grant.peer_device_id}) 转发，按外部请求审慎执行]\n${content}`.slice(
              0,
              2000,
            )
          : content;
      try {
        const snap = await adapter.snapshot(externalId, null, { fresh: true });
        if (snap.closed) {
          const updated = store.remote.inbound.updateResult(grant.peer_device_id, requestId, {
            status: "rejected",
            error: snap.send_reason ?? "目标外部会话不存在或已归档",
            now: now(),
          })!;
          audit("remote_send", "rejected", grant.peer_device_id, "session_closed");
          return {
            accepted: true,
            duplicate: false,
            status: updated.status,
            external_ref: updated.external_ref,
            error: updated.error,
            acked_at: updated.acked_at,
            ack_summary: updated.ack_summary,
          };
        }
        if (agentId === "claude" && snap.held !== true) {
          const updated = store.remote.inbound.updateResult(grant.peer_device_id, requestId, {
            status: "rejected",
            error: "目标 Claude 未在可见终端运行（首版远端发送不允许后台 resume）",
            now: now(),
          })!;
          audit("remote_send", "rejected", grant.peer_device_id, "not_visible");
          return {
            accepted: true,
            duplicate: false,
            status: updated.status,
            external_ref: updated.external_ref,
            error: updated.error,
            acked_at: updated.acked_at,
            ack_summary: updated.ack_summary,
          };
        }
        const sendRes = await adapter.sendMessage(externalId, taggedContent, {
          visibleOnly: true,
          ...(deepThink ? { deepThink: true } : {}),
          messageId: `remote-in:${grant.peer_device_id}:${requestId}`,
        });
        const updated = store.remote.inbound.updateResult(grant.peer_device_id, requestId, {
          status: sendRes.status,
          external_ref: sendRes.status === "sent" ? sendRes.external_ref : null,
          error:
            sendRes.status === "rejected"
              ? sendRes.reason
              : sendRes.status === "failed" || sendRes.status === "unknown"
                ? sendRes.error
                : null,
          now: now(),
        })!;
        audit("remote_send", updated.status, grant.peer_device_id, null);
        return {
          accepted: true,
          duplicate: false,
          status: updated.status,
          external_ref: updated.external_ref,
          error: updated.error,
          acked_at: updated.acked_at,
          ack_summary: updated.ack_summary,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const updated = store.remote.inbound.updateResult(grant.peer_device_id, requestId, {
          status: "unknown",
          error: msg,
          now: now(),
        })!;
        audit("remote_send", "unknown", grant.peer_device_id, "delivery_unknown");
        return {
          accepted: true,
          duplicate: false,
          status: updated.status,
          external_ref: updated.external_ref,
          error: updated.error,
          acked_at: updated.acked_at,
          ack_summary: updated.ack_summary,
        };
      }
    }

    if (action === "message.status") {
      const requestId = validateNonEmptyString(params.request_id, "request_id", 200);
      const record = store.remote.inbound.get(grant.peer_device_id, requestId);
      if (!record) {
        return { found: false };
      }
      return {
        found: true,
        status: record.status,
        external_ref: record.external_ref,
        error: record.error,
        acked_at: record.acked_at,
        ack_summary: record.ack_summary,
        recorded_at: record.created_at,
      };
    }

    if (action === "message.progress") {
      if (!grant.permissions.read) {
        throw new RemoteProtocolError("permission_denied", "对方未授予读取进度权限");
      }
      const requestId = validateNonEmptyString(params.request_id, "request_id", 200);
      const record = store.remote.inbound.get(grant.peer_device_id, requestId);
      if (!record) {
        throw new RemoteProtocolError("not_found", "未找到该设备发起的原发送请求");
      }
      if (!checkSessionAllowed(grant, record.external_session_id)) {
        throw new RemoteProtocolError("session_not_authorized", "该会话已不在授权白名单内");
      }
      const adapter = adapters.get(record.agent);
      if (!adapter.messageProgress) {
        throw new RemoteProtocolError("permission_denied", `${record.agent} 不支持消息进度查询`);
      }
      return await adapter.messageProgress(record.external_session_id, {
        message_id: `remote-in:${grant.peer_device_id}:${requestId}`,
        content: "",
        external_ref: record.external_ref,
        created_at: record.created_at,
      });
    }

    if (action === "outbox.pull") {
      if (!grant.permissions.notify) {
        throw new RemoteProtocolError("permission_denied", "对方未授予领取主动通知权限");
      }
      const afterSeq =
        typeof params.after_seq === "number" && Number.isSafeInteger(params.after_seq)
          ? Math.max(0, params.after_seq)
          : undefined;
      const epoch = typeof params.epoch === "string" ? params.epoch : null;
      const limit =
        typeof params.limit === "number" && Number.isSafeInteger(params.limit)
          ? Math.min(Math.max(1, params.limit), 50)
          : 50;
      return store.remote.outbox.pull(grant.id, {
        after_seq: afterSeq,
        epoch,
        limit,
        now: now(),
      });
    }

    if (action === "outbox.ack") {
      if (!grant.permissions.notify) {
        throw new RemoteProtocolError("permission_denied", "对方未授予领取主动通知权限");
      }
      const epoch = validateNonEmptyString(params.epoch, "epoch");
      const ackSeq =
        typeof params.ack_seq === "number" && Number.isSafeInteger(params.ack_seq) && params.ack_seq >= 0
          ? params.ack_seq
          : (() => {
              throw new RemoteProtocolError("invalid_payload", "ack_seq 必须为非负整数");
            })();
      const acked = store.remote.outbox.ack(grant.id, { epoch, ack_seq: ackSeq, now: now() });
      if (!acked) {
        throw new RemoteProtocolError("invalid_payload", "outbox epoch 不匹配，请重新拉取");
      }
      return acked;
    }

    throw new RemoteProtocolError("invalid_payload", `不支持的动作：${action}`);
  }

  async function handleRpc(req: http.IncomingMessage, res: http.ServerResponse) {
    cleanupExpiredPairingState();
    const peerDeviceId = String(req.headers["x-conch-peer"] ?? "").trim();
    const genHeader = String(req.headers["x-conch-gen"] ?? "").trim();
    const tsHeader = String(req.headers["x-conch-timestamp"] ?? "").trim();
    const nonce = String(req.headers["x-conch-nonce"] ?? "").trim();
    const signature = String(req.headers["x-conch-signature"] ?? "").trim();
    const grantGeneration = Number(genHeader);
    const timestamp = Number(tsHeader);

    if (
      !peerDeviceId ||
      !Number.isSafeInteger(grantGeneration) ||
      grantGeneration < 1 ||
      !Number.isSafeInteger(timestamp) ||
      !nonce ||
      nonce.length > 128 ||
      !signature
    ) {
      if (!isAnonCooledDown()) recordAnonFailure("missing_headers");
      sendEmpty404(res);
      return;
    }

    // 查授权记录（包含 revoked 墓碑）
    const grant = store.remote.grants.getByPeerDeviceId(peerDeviceId);
    if (!grant) {
      if (!isAnonCooledDown()) recordAnonFailure("unknown_peer", peerDeviceId);
      sendEmpty404(res);
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBody(req, MAX_ENCRYPTED_REQUEST_BYTES);
    } catch (err) {
      if (err instanceof RemoteProtocolError && err.code === "payload_too_large") {
        sendSignedPlainError({
          res,
          httpStatus: 413,
          peerDeviceId,
          grantGeneration: grant.grant_generation,
          reqNonce: nonce,
          code: "payload_too_large",
          message: err.message,
          retryable: false,
        });
        return;
      }
      sendEmpty404(res);
      return;
    }

    const self = identity.ensure();
    // 撤销墓碑：验签或直接用 B 私钥返回已签名的 credential_revoked，让 A 精确进入「凭证已失效」
    if (grant.status === "revoked") {
      const sigOk = verifyEd25519(
        grant.peer_sign_public_key,
        buildRequestCanonical({
          method: "POST",
          path: "/api/remote/v1/rpc",
          peer_device_id: peerDeviceId,
          target_device_id: self.device_id,
          grant_generation: grantGeneration,
          timestamp,
          nonce,
          body_sha256: sha256Hex(rawBody),
        }),
        signature,
      );
      if (!sigOk) {
        recordAnonFailure("revoked_bad_sig", peerDeviceId);
        sendEmpty404(res);
        return;
      }
      audit("rpc_revoked_rejected", "revoked", peerDeviceId, "credential_revoked");
      sendSignedPlainError({
        res,
        httpStatus: 403,
        peerDeviceId,
        grantGeneration,
        reqNonce: nonce,
        code: "credential_revoked",
        message: "该设备的配对授权已被目标机撤销，请重新配对",
        retryable: false,
      });
      return;
    }

    // 校验 A 签名（已认证路径不受匿名熔断器阻断！）
    const sigValid = verifyEd25519(
      grant.peer_sign_public_key,
      buildRequestCanonical({
        method: "POST",
        path: "/api/remote/v1/rpc",
        peer_device_id: peerDeviceId,
        target_device_id: self.device_id,
        grant_generation: grantGeneration,
        timestamp,
        nonce,
        body_sha256: sha256Hex(rawBody),
      }),
      signature,
    );
    if (!sigValid) {
      recordAnonFailure("bad_signature", peerDeviceId);
      audit("rpc_auth", "failed", peerDeviceId, "signature_invalid");
      sendEmpty404(res);
      return;
    }

    if (grantGeneration !== grant.grant_generation) {
      sendSignedPlainError({
        res,
        httpStatus: 403,
        peerDeviceId,
        grantGeneration: grant.grant_generation,
        reqNonce: nonce,
        code: "credential_revoked",
        message: "授权代次已轮换或失效，请重新配对",
        retryable: false,
      });
      return;
    }

    // 校验防重放窗口与重启 epoch（签名已通过，返回带 B 服务器时间的签名错误方便排查 NTP）
    const replayCheck = replayGuard.checkAndRemember(peerDeviceId, nonce, timestamp, now());
    if (!replayCheck.ok) {
      audit("rpc_replay", "rejected", peerDeviceId, replayCheck.reason);
      sendSignedPlainError({
        res,
        httpStatus: 401,
        peerDeviceId,
        grantGeneration: grant.grant_generation,
        reqNonce: nonce,
        code: "replay_detected",
        message:
          replayCheck.reason === "timestamp_out_of_window"
            ? "请求时间戳与目标机偏差超过 5 分钟，请检查两台设备系统时间（NTP）"
            : "请求已过期或被重放，请发起新请求",
        retryable: replayCheck.reason === "before_boot_epoch",
        serverTimeMs: now(),
      });
      return;
    }

    // 单设备并发与速率限流
    const currentInflight = peerInflight.get(peerDeviceId) ?? 0;
    if (currentInflight >= MAX_PEER_CONCURRENCY || !checkPeerRateLimit(peerDeviceId)) {
      sendSignedPlainError({
        res,
        httpStatus: 429,
        peerDeviceId,
        grantGeneration: grant.grant_generation,
        reqNonce: nonce,
        code: "rate_limited",
        message: "单设备请求过于频繁，请稍后重试",
        retryable: true,
      });
      return;
    }

    const secret = grantSecrets.get(grant.id, grant.grant_generation);
    if (!secret) {
      sendSignedPlainError({
        res,
        httpStatus: 403,
        peerDeviceId,
        grantGeneration: grant.grant_generation,
        reqNonce: nonce,
        code: "credential_revoked",
        message: "目标机缺少对应代次密钥，请重新配对",
        retryable: false,
      });
      return;
    }

    peerInflight.set(peerDeviceId, currentInflight + 1);
    try {
      let rpcReq;
      try {
        const envelope = validateEncryptedEnvelope(JSON.parse(rawBody.toString("utf8")));
        const aad = buildRequestAad({
          peer_device_id: peerDeviceId,
          target_device_id: self.device_id,
          grant_generation: grant.grant_generation,
          timestamp,
          nonce,
        });
        const plain = decryptPayload(secret.key_a2b, envelope, aad);
        rpcReq = validateRpcRequest(plain);
      } catch (err) {
        const code = err instanceof RemoteProtocolError ? err.code : "decrypt_failed";
        const message = err instanceof Error ? err.message : "密文或协议载荷无效";
        sendEncryptedRpcResponse({
          res,
          httpStatus: 400,
          grant,
          keyB2A: secret.key_b2a,
          reqNonce: nonce,
          payload: {
            ok: false,
            protocol_version: REMOTE_PROTOCOL_VERSION,
            error: { code, message, retryable: false },
          },
        });
        return;
      }

      try {
        const data = await dispatchRpcAction(grant, rpcReq.action, rpcReq.params);
        sendEncryptedRpcResponse({
          res,
          httpStatus: 200,
          grant,
          keyB2A: secret.key_b2a,
          reqNonce: nonce,
          payload: {
            ok: true,
            protocol_version: REMOTE_PROTOCOL_VERSION,
            data,
          },
        });
      } catch (err) {
        const code = err instanceof RemoteProtocolError ? err.code : "unavailable";
        const message = err instanceof Error ? err.message : "远程操作执行失败";
        const retryable = err instanceof RemoteProtocolError ? err.retryable : false;
        sendEncryptedRpcResponse({
          res,
          httpStatus: 200,
          grant,
          keyB2A: secret.key_b2a,
          reqNonce: nonce,
          payload: {
            ok: false,
            protocol_version: REMOTE_PROTOCOL_VERSION,
            error: { code, message, retryable },
          },
        });
      }
    } finally {
      const left = (peerInflight.get(peerDeviceId) ?? 1) - 1;
      if (left <= 0) peerInflight.delete(peerDeviceId);
      else peerInflight.set(peerDeviceId, left);
    }
  }

  async function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    if (closing) {
      res.statusCode = 503;
      res.end();
      return;
    }
    const urlPath = (req.url ?? "").split("?")[0] ?? "";
    if (req.method !== "POST") {
      recordAnonFailure("method_not_post");
      sendEmpty404(res);
      return;
    }
    if (urlPath === "/api/remote/v1/rpc") {
      await handleRpc(req, res);
      return;
    }
    if (urlPath === "/api/remote/v1/pair/commit") {
      await handlePairCommit(req, res);
      return;
    }
    if (urlPath === "/api/remote/v1/pair/reveal") {
      await handlePairReveal(req, res);
      return;
    }
    if (urlPath === "/api/remote/v1/pair/poll") {
      await handlePairPoll(req, res);
      return;
    }
    recordAnonFailure("unknown_path");
    sendEmpty404(res);
  }

  function startGateWatcher() {
    if (gateTimer) clearInterval(gateTimer);
    gateTimer = setInterval(() => {
      cleanupExpiredPairingState();
      const t = now();
      if (gateExpiresAt !== null && t >= gateExpiresAt) {
        log("远程访问总闸已到达 TTL 有效期，自动关闭端口");
        audit("gate_auto_closed", "expired", null, "ttl_expired");
        void stopGate();
        return;
      }
      if (
        idleTimeoutMs !== null &&
        lastBusinessActivityAt !== null &&
        t - lastBusinessActivityAt >= idleTimeoutMs
      ) {
        log("远程访问总闸连续闲置超时，自动关闭端口");
        audit("gate_auto_closed", "idle", null, "idle_timeout");
        void stopGate();
      }
    }, 5_000);
    gateTimer.unref?.();
  }

  async function startGate(opts: RemoteGateStartOptions = {}) {
    if (servers.length > 0) {
      await stopGate();
    }
    const self = identity.ensure();
    // 检测 device_id 云盘同步撞车
    if (
      store.remote.peers.getByRemoteDeviceId(self.device_id) ||
      store.remote.grants.getByPeerDeviceId(self.device_id)
    ) {
      throw new Error("检测到本机 device_id 与已存远端设备冲突（可能同步了 $DSH_HOME），请先重置本机设备身份");
    }

    const mode: ListenMode = opts.listen_mode ?? "loopback";
    if (mode === "all" && opts.confirm_all_interfaces !== true) {
      throw new TypeError("监听 0.0.0.0 必须显式确认本机防火墙风险（confirm_all_interfaces=true）");
    }
    const ttlSeconds = opts.ttl_seconds === undefined ? 8 * 3600 : opts.ttl_seconds;
    if (ttlSeconds === null && opts.confirm_manual_ttl !== true) {
      throw new TypeError("选择手动关闭（无 TTL）必须二次确认公网长期暴露风险（confirm_manual_ttl=true）");
    }
    if (ttlSeconds !== null && (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86400)) {
      throw new TypeError("TTL 有效期必须为 60～86400 秒或 null（手动关闭）");
    }
    const idleSec = opts.idle_timeout_seconds === undefined ? 2 * 3600 : opts.idle_timeout_seconds;
    if (idleSec !== null && (!Number.isSafeInteger(idleSec) || idleSec < 60 || idleSec > 86400)) {
      throw new TypeError("闲置自动关闭时间必须为 60～86400 秒或 null");
    }

    let hosts: string[];
    if (mode === "loopback") {
      hosts = ["127.0.0.1"];
    } else if (mode === "all") {
      hosts = ["0.0.0.0"];
    } else {
      const requested = (opts.interfaces ?? []).map((s) => s.trim()).filter(Boolean);
      if (requested.length === 0) {
        throw new TypeError("指定网卡模式至少选择一个监听地址");
      }
      hosts = [...new Set(requested)];
    }

    const targetPort = opts.port ?? options.port ?? DEFAULT_REMOTE_PORT;
    closing = false;
    replayGuard = new NonceReplayGuard({ bootEpochMs: now() });
    const started: { host: string; server: http.Server; port: number }[] = [];
    try {
      for (const host of hosts) {
        const srv = http.createServer((req, res) => {
          void onRequest(req, res).catch(() => {
            if (!res.headersSent) sendEmpty404(res);
          });
        });
        srv.headersTimeout = 10_000;
        srv.requestTimeout = 30_000;
        await new Promise<void>((resolve, reject) => {
          srv.once("error", reject);
          srv.listen(targetPort, host, () => {
            srv.off("error", reject);
            resolve();
          });
        });
        const addr = srv.address() as AddressInfo;
        started.push({ host, server: srv, port: addr.port });
      }
    } catch (err) {
      for (const item of started) {
        item.server.closeAllConnections?.();
        item.server.close();
      }
      throw err;
    }

    servers = started;
    listenMode = mode;
    boundAddresses = started.map((s) => `http://${s.host}:${s.port}`);
    const t = now();
    gateStartedAt = t;
    gateExpiresAt = ttlSeconds === null ? null : t + ttlSeconds * 1000;
    idleTimeoutMs = idleSec === null ? null : idleSec * 1000;
    lastBusinessActivityAt = t;
    startGateWatcher();
    audit("gate_opened", "ok", null, `${mode}:${targetPort}`);
    return status();
  }

  async function stopGate() {
    closing = true;
    if (gateTimer) {
      clearInterval(gateTimer);
      gateTimer = null;
    }
    activeCode = null;
    const current = servers;
    servers = [];
    boundAddresses = [];
    gateStartedAt = null;
    gateExpiresAt = null;
    lastBusinessActivityAt = null;
    await Promise.allSettled(
      current.map(
        ({ server }) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
          }),
      ),
    );
    closing = false;
    if (current.length > 0) audit("gate_closed", "ok", null, null);
    return status();
  }

  function generateCode() {
    cleanupExpiredPairingState();
    if (servers.length === 0) {
      throw new Error("请先开启本机远程访问总闸，再生成配对码");
    }
    if (now() < pairingCooldownUntil) {
      const waitSec = Math.ceil((pairingCooldownUntil - now()) / 1000);
      throw new Error(`配对码处于安全冷却中，请 ${waitSec} 秒后重试`);
    }
    const code = generatePairingCode();
    const t = now();
    activeCode = {
      code,
      normalized: normalizePairingCode(code),
      created_at: t,
      expires_at: t + PAIRING_WINDOW_MS,
      failures: 0,
      accepting_new: true,
    };
    lastPairingInvalidatedReason = null;
    audit("pair_code_generated", "ok", null, null);
    return {
      pairing_code: code,
      expires_at: activeCode.expires_at,
    };
  }

  function approvePairing(input: {
    pair_request_id: string;
    permissions?: Partial<RemotePermissions>;
    session_scope?: RemoteSessionScope;
    session_allowlist?: string[];
    mask_cwd?: boolean;
  }) {
    cleanupExpiredPairingState();
    const session = pendingPairs.get(input.pair_request_id);
    if (!session || session.status !== "waiting_approval" || !session.peer_sign_public_key || !session.peer_eph_public_key || !session.nonce_a) {
      throw new Error("待审批的配对请求不存在或已过期");
    }
    const permissions: RemotePermissions = {
      read: input.permissions?.read ?? true,
      notify: input.permissions?.notify ?? true,
      // 默认最小权限：发送消息默认关闭，须显式开启
      send: input.permissions?.send ?? false,
    };
    const scope: RemoteSessionScope = input.session_scope === "allowlist" ? "allowlist" : "all";
    const allowlist = Array.isArray(input.session_allowlist)
      ? input.session_allowlist.filter((s) => typeof s === "string" && s.trim())
      : [];
    const maskCwd = input.mask_cwd ?? true;
    const t = now();
    const grant = store.remote.grants.createOrResetPending({
      peer_device_id: session.peer_device_id,
      peer_name: session.peer_name,
      peer_sign_public_key: session.peer_sign_public_key,
      key_fingerprint: publicKeyFingerprint(session.peer_sign_public_key),
      permissions,
      session_scope: scope,
      session_allowlist: allowlist,
      mask_cwd: maskCwd,
      now: t,
    });
    const self = identity.ensure();
    const keys = deriveDirectionKeys({
      my_eph_private_key: session.eph_b_private_key,
      peer_eph_public_key: session.peer_eph_public_key,
      a_device_id: session.peer_device_id,
      b_device_id: self.device_id,
      grant_generation: grant.grant_generation,
      nonce_a: session.nonce_a,
      nonce_b: session.nonce_b,
    });
    grantSecrets.set(grant.id, {
      ...keys,
      grant_generation: grant.grant_generation,
      updated_at: t,
    });
    const approvalPayload = `conch/t9/v1/approved|${session.pair_request_id}|${session.peer_device_id}|${self.device_id}|${grant.grant_generation}`;
    session.status = "approved";
    session.grant_id = grant.id;
    session.grant_generation = grant.grant_generation;
    session.approved_permissions = permissions;
    session.approval_signature = signEd25519(self.sign_private_key, approvalPayload);
    session.claim_expires_at = t + PAIRING_CLAIM_WINDOW_MS;
    // 停止接受新申请，但为当前已批准请求保留 90s 幂等领取窗
    if (activeCode) activeCode.accepting_new = false;
    audit("pair_approved", "pending_confirm", session.peer_device_id, `gen:${grant.grant_generation}`);
    return grant;
  }

  function rejectPairing(pairRequestId: string) {
    const session = pendingPairs.get(pairRequestId);
    if (!session) return false;
    session.status = "rejected";
    audit("pair_rejected", "rejected", session.peer_device_id, null);
    return true;
  }

  function revokeGrant(grantId: string) {
    // 幂等撤销顺序：先落 DB 墓碑（清空 Outbox）→ 再删独立密钥文件
    const revoked = store.remote.grants.revoke(grantId, now());
    if (!revoked) return null;
    grantSecrets.delete(grantId);
    audit("grant_revoked", "revoked", revoked.peer_device_id, null);
    return revoked;
  }

  function gcOrphanSecrets() {
    const valid = new Set(
      store.remote.grants
        .list({ includeRevoked: false })
        .map((g) => g.id),
    );
    return grantSecrets.gc(valid);
  }

  function status() {
    cleanupExpiredPairingState();
    const self = identity.ensure();
    return {
      running: servers.length > 0,
      device_id: self.device_id,
      device_name: self.device_name,
      key_fingerprint: self.key_fingerprint,
      listen_mode: listenMode,
      bound_addresses: boundAddresses,
      port: servers[0]?.port ?? options.port ?? DEFAULT_REMOTE_PORT,
      gate_started_at: gateStartedAt,
      gate_expires_at: gateExpiresAt,
      idle_timeout_seconds: idleTimeoutMs === null ? null : Math.round(idleTimeoutMs / 1000),
      last_business_activity_at: lastBusinessActivityAt,
      available_interfaces: listNetworkInterfaces(),
      pairing_window: activeCode && activeCode.accepting_new
        ? {
            active: true,
            pairing_code: activeCode.code,
            expires_at: activeCode.expires_at,
            failures: activeCode.failures,
          }
        : {
            active: false,
            cooldown_until: now() < pairingCooldownUntil ? pairingCooldownUntil : null,
            last_invalidated_reason: lastPairingInvalidatedReason,
          },
      pending_approvals: [...pendingPairs.values()]
        .filter((s) => s.status === "waiting_approval")
        .map((s) => ({
          pair_request_id: s.pair_request_id,
          peer_device_id: s.peer_device_id,
          peer_name: s.peer_name,
          sas_code: s.sas_code ?? "",
          created_at: s.created_at,
        })),
      grants: store.remote.grants.list({ includeRevoked: false }),
      max_grants: 5,
      permission_checks: [
        identity.permissionCheck(),
        grantSecrets.permissionCheck(),
      ],
    };
  }

  return {
    startGate,
    stopGate,
    generateCode,
    approvePairing,
    rejectPairing,
    updateGrant(
      grantId: string,
      patch: {
        peer_name?: string;
        permissions?: RemotePermissions;
        session_scope?: RemoteSessionScope;
        session_allowlist?: string[];
        mask_cwd?: boolean;
      },
    ) {
      const updated = store.remote.grants.updatePolicy(grantId, { ...patch, now: now() });
      if (updated) audit("grant_updated", "ok", updated.peer_device_id, null);
      return updated;
    },
    revokeGrant,
    gcOrphanSecrets,
    status,
    onLocalPush(input: {
      event_id: string;
      agent: Agent;
      external_session_id: string;
      summary: string;
      result: Result;
      external_ref: string | null;
    }) {
      return store.remote.outbox.fanout({
        ...input,
        origin_device_id: "local",
        now: now(),
      });
    },
  };
}

export type RemoteHostServer = ReturnType<typeof createRemoteHostServer>;
