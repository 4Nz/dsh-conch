import { randomUUID } from "node:crypto";
import type {
  Agent,
  RelayStore,
  RemotePeer,
  RemotePermissions,
} from "../../storage/index.js";
import {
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
  generateX25519KeyPair,
  randomNonceBase64Url,
  sha256Hex,
  signEd25519,
  verifyEd25519,
} from "./crypto.js";
import {
  EndpointPolicyError,
  detectHtmlProxyError,
  remoteHttpRequest,
  validateOutboundEndpoint,
} from "./network.js";
import {
  MAX_ENCRYPTED_RESPONSE_BYTES,
  RemoteProtocolError,
  isPlainObject,
  validateEncryptedEnvelope,
  validateRpcResponse,
  type RemoteRpcAction,
} from "./protocol.js";
import type {
  createDeviceIdentityStore,
  createSecretKeyringStore,
} from "./secrets.js";

interface ClientPairingSession {
  pairing_session_id: string;
  endpoint_url: string;
  tls_ca_or_pin: string | null;
  name: string;
  pairing_code: string;
  pair_request_id: string;
  poll_secret: string;
  eph_a_private_key: string;
  eph_a_public_key: string;
  nonce_a: string;
  nonce_b: string;
  remote_device_id: string;
  remote_device_name: string;
  remote_sign_public_key: string;
  remote_eph_public_key: string;
  sas_code: string;
  created_at: number;
}

export interface RemoteClientOptions {
  store: RelayStore;
  identity: ReturnType<typeof createDeviceIdentityStore>;
  peerSecrets: ReturnType<typeof createSecretKeyringStore>;
  onPeerRevoked?: (remoteDeviceId: string) => Promise<void> | void;
  lookupFn?: (host: string) => Promise<string[]>;
  now?: () => number;
}

export function createRemoteClient(options: RemoteClientOptions) {
  const { store, identity, peerSecrets, onPeerRevoked, lookupFn } = options;
  const now = options.now ?? Date.now;
  const pairingSessions = new Map<string, ClientPairingSession>();

  async function callRpcWithKey<T = unknown>(input: {
    endpointUrl: string;
    tlsCaOrPin?: string | null;
    remoteDeviceId: string;
    remoteSignPublicKey: string;
    grantGeneration: number;
    keyA2B: string;
    keyB2A: string;
    action: RemoteRpcAction;
    params: Record<string, unknown>;
    timeoutMs?: number;
    peerId?: string;
    endpointGeneration?: number;
  }): Promise<T> {
    const self = identity.ensure();
    const timestamp = now();
    const nonce = randomNonceBase64Url(16);
    const aad = buildRequestAad({
      peer_device_id: self.device_id,
      target_device_id: input.remoteDeviceId,
      grant_generation: input.grantGeneration,
      timestamp,
      nonce,
    });
    const envelope = encryptPayload(
      input.keyA2B,
      {
        protocol_version: REMOTE_PROTOCOL_VERSION,
        action: input.action,
        params: input.params,
      },
      aad,
    );
    const rawReq = Buffer.from(JSON.stringify(envelope), "utf8");
    const sig = signEd25519(
      self.sign_private_key,
      buildRequestCanonical({
        method: "POST",
        path: "/api/remote/v1/rpc",
        peer_device_id: self.device_id,
        target_device_id: input.remoteDeviceId,
        grant_generation: input.grantGeneration,
        timestamp,
        nonce,
        body_sha256: sha256Hex(rawReq),
      }),
    );

    let res;
    try {
      res = await remoteHttpRequest({
        endpointUrl: input.endpointUrl,
        path: "/api/remote/v1/rpc",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-conch-peer": self.device_id,
          "x-conch-gen": String(input.grantGeneration),
          "x-conch-timestamp": String(timestamp),
          "x-conch-nonce": nonce,
          "x-conch-signature": sig,
        },
        body: rawReq,
        timeoutMs: input.timeoutMs ?? 15_000,
        maxResponseBytes: MAX_ENCRYPTED_RESPONSE_BYTES,
        tlsCaOrPin: input.tlsCaOrPin,
        lookupFn,
      });
    } catch (err) {
      if (err instanceof EndpointPolicyError) {
        const isTransport =
          err.code === "timeout" ||
          err.code === "connection_refused" ||
          err.code === "dns_error" ||
          err.code === "unreachable_need_tunnel";
        if (input.peerId && isTransport) {
          store.remote.peers.update(input.peerId, {
            status: "unreachable",
            last_error_code: err.code,
            last_error: err.message,
            expected_endpoint_generation: input.endpointGeneration,
            now: now(),
          });
        }
        throw new RemoteProtocolError(
          isTransport ? "remote_unreachable" : err.code,
          err.message,
          isTransport,
        );
      }
      throw new RemoteProtocolError(
        "remote_unreachable",
        err instanceof Error ? err.message : String(err),
        true,
      );
    }

    const htmlErr = detectHtmlProxyError(res.headers["content-type"] ?? "", res.bodyText);
    if (htmlErr) {
      if (input.peerId && htmlErr.code === "gate_closed_or_tunnel_down") {
        store.remote.peers.update(input.peerId, {
          status: "unreachable",
          last_error_code: htmlErr.code,
          last_error: htmlErr.message,
          expected_endpoint_generation: input.endpointGeneration,
          now: now(),
        });
      }
      throw new RemoteProtocolError(
        htmlErr.code,
        htmlErr.message,
        htmlErr.code === "gate_closed_or_tunnel_down",
      );
    }

    // 空 404（非配对期隐身或反代 404）：不能草率判为撤销，按未确认/不可达处理
    if (res.status === 404 && res.rawBody.length === 0) {
      if (input.peerId) {
        store.remote.peers.update(input.peerId, {
          status: "unreachable",
          last_error_code: "device_mismatch",
          last_error: "对端返回静默 404（可能是目标地址错误、对端未识别本机或代理路径异常）",
          expected_endpoint_generation: input.endpointGeneration,
          now: now(),
        });
      }
      throw new RemoteProtocolError(
        "device_mismatch",
        "对端返回静默 404（目标地址与原设备身份不匹配或对端未识别当前设备）",
        false,
        { http_status: 404 },
      );
    }

    const resSig = res.headers["x-conch-signature"] ?? "";
    if (!resSig) {
      throw new RemoteProtocolError(
        "wrong_service",
        `目标地址响应缺少海螺签名头（HTTP ${res.status}）`,
        false,
        { http_status: res.status },
      );
    }
    const resCanonical = buildResponseCanonical({
      method: "POST",
      path: "/api/remote/v1/rpc",
      responder_device_id: input.remoteDeviceId,
      peer_device_id: self.device_id,
      grant_generation: input.grantGeneration,
      req_nonce: nonce,
      http_status: res.status,
      body_sha256: sha256Hex(res.rawBody),
    });
    if (!verifyEd25519(input.remoteSignPublicKey, resCanonical, resSig)) {
      throw new RemoteProtocolError(
        "device_mismatch",
        "对端响应签名校验失败（目标地址可能指向了另一台设备或响应被篡改）",
        false,
        { http_status: res.status },
      );
    }

    // 403/401/413/429 为 B 侧签名的明文协议错误（例如撤销墓碑、时钟偏差）
    if (res.status !== 200) {
      let parsedErr;
      try {
        parsedErr = validateRpcResponse(JSON.parse(res.bodyText));
      } catch {
        throw new RemoteProtocolError("invalid_payload", `无法解析对端签名错误（HTTP ${res.status}）`);
      }
      if (!parsedErr.ok) {
        if (parsedErr.error.code === "credential_revoked" && input.peerId) {
          store.remote.peers.update(input.peerId, {
            status: "credential_revoked",
            last_error_code: "credential_revoked",
            last_error: parsedErr.error.message,
            expected_endpoint_generation: input.endpointGeneration,
            now: now(),
          });
          peerSecrets.delete(input.peerId);
          await onPeerRevoked?.(input.remoteDeviceId);
        }
        throw new RemoteProtocolError(
          parsedErr.error.code,
          parsedErr.error.message,
          parsedErr.error.retryable,
          {
            server_time_ms: parsedErr.error.server_time_ms,
            http_status: res.status,
          },
        );
      }
      throw new RemoteProtocolError("invalid_payload", `对端返回非 200 成功体（HTTP ${res.status}）`);
    }

    // 解密业务响应
    let decrypted;
    try {
      const resEnvelope = validateEncryptedEnvelope(JSON.parse(res.bodyText));
      const resAad = buildResponseAad({
        responder_device_id: input.remoteDeviceId,
        peer_device_id: self.device_id,
        grant_generation: input.grantGeneration,
        req_nonce: nonce,
        http_status: res.status,
      });
      decrypted = decryptPayload(input.keyB2A, resEnvelope, resAad);
    } catch (err) {
      throw new RemoteProtocolError(
        "decrypt_failed",
        err instanceof Error ? err.message : "解密远端响应失败",
      );
    }
    const rpcRes = validateRpcResponse(decrypted);
    if (input.peerId) {
      store.remote.peers.update(input.peerId, {
        status: "connected",
        last_error_code: null,
        last_error: null,
        last_seen_at: now(),
        expected_endpoint_generation: input.endpointGeneration,
        now: now(),
      });
    }
    if (!rpcRes.ok) {
      throw new RemoteProtocolError(
        rpcRes.error.code,
        rpcRes.error.message,
        rpcRes.error.retryable,
        { server_time_ms: rpcRes.error.server_time_ms },
      );
    }
    return rpcRes.data as T;
  }

  async function callPeerRpc<T = unknown>(
    peer: RemotePeer,
    action: RemoteRpcAction,
    params: Record<string, unknown>,
    options?: { allowWhenDisconnected?: boolean; endpointOverride?: string; tlsOverride?: string | null },
  ): Promise<T> {
    if (!options?.allowWhenDisconnected && peer.status === "disconnected") {
      throw new RemoteProtocolError(
        "remote_unreachable",
        `远程设备「${peer.name}」已手动断开，请先在「设置 → 设备连接」重新连接`,
        false,
      );
    }
    if (peer.status === "credential_revoked") {
      throw new RemoteProtocolError(
        "credential_revoked",
        `远程设备「${peer.name}」的配对凭证已失效，请重新配对`,
        false,
      );
    }
    const secret = peerSecrets.get(peer.id, peer.grant_generation);
    if (!secret) {
      throw new RemoteProtocolError(
        "credential_revoked",
        `本机缺少远程设备「${peer.name}」的密钥文件，请重新配对`,
        false,
      );
    }
    return callRpcWithKey<T>({
      endpointUrl: options?.endpointOverride ?? peer.endpoint_url,
      tlsCaOrPin: options?.tlsOverride !== undefined ? options.tlsOverride : peer.tls_ca_or_pin,
      remoteDeviceId: peer.remote_device_id,
      remoteSignPublicKey: peer.remote_sign_public_key,
      grantGeneration: peer.grant_generation,
      keyA2B: secret.key_a2b,
      keyB2A: secret.key_b2a,
      action,
      params,
      peerId: options?.endpointOverride ? undefined : peer.id,
      endpointGeneration: options?.endpointOverride ? undefined : peer.endpoint_generation,
    });
  }

  // 分层连通性探测：区分匿名直连探测（配对前）与已配对设备验签探测（连接/改地址）。
  async function probe(input: {
    endpoint_url: string;
    peer_id?: string;
    tls_ca_or_pin?: string | null;
  }) {
    const endpointUrl = input.endpoint_url.trim();
    const layers: { step: string; ok: boolean; detail: string }[] = [];
    try {
      const validated = await validateOutboundEndpoint(endpointUrl, { lookupFn });
      layers.push({
        step: "address_policy",
        ok: true,
        detail:
          validated.protocol === "https:"
            ? `HTTPS 地址策略通过（${validated.url.host}）`
            : `私网/组网 HTTP 地址策略通过（解析 IP：${validated.resolvedIp}）`,
      });
    } catch (err) {
      const code = err instanceof EndpointPolicyError ? err.code : "invalid_url";
      const message = err instanceof Error ? err.message : String(err);
      layers.push({ step: "address_policy", ok: false, detail: message });
      return {
        reachable: false,
        needs_tunnel: code === "dns_error",
        code,
        message,
        layers,
      };
    }

    // 情况 A：已配对设备或改地址验签探测（走双向签名 device.ping）
    if (input.peer_id) {
      const peer = store.remote.peers.get(input.peer_id);
      if (!peer) {
        return {
          reachable: false,
          needs_tunnel: false,
          code: "not_found",
          message: "未找到指定的远程连接配置",
          layers,
        };
      }
      try {
        const pong = await callPeerRpc<{
          device_id: string;
          device_name: string;
          plugin_version: string;
          grant_generation: number;
          permissions: RemotePermissions;
          agents: Agent[];
          server_time_ms: number;
          gate_expires_at: number | null;
        }>(peer, "device.ping", { probe: true }, {
          allowWhenDisconnected: true,
          endpointOverride: endpointUrl,
          tlsOverride: input.tls_ca_or_pin,
        });
        if (pong.device_id !== peer.remote_device_id) {
          layers.push({
            step: "identity_verify",
            ok: false,
            detail: "目标地址对应另一台设备，拒绝切换以防路由串台",
          });
          return {
            reachable: false,
            needs_tunnel: false,
            code: "device_mismatch",
            message: "目标地址对应另一台设备（device_id 不匹配），已拒绝切换",
            layers,
          };
        }
        layers.push({
          step: "signed_ping",
          ok: true,
          detail: `双向验签与 E2EE 通信正常（${pong.device_name}）`,
        });
        return {
          reachable: true,
          needs_tunnel: false,
          code: "reachable",
          message: `连接与双向验签成功：${pong.device_name}`,
          device: pong,
          layers,
        };
      } catch (err) {
        const code = err instanceof RemoteProtocolError ? err.code : "unreachable_need_tunnel";
        const message = err instanceof Error ? err.message : String(err);
        layers.push({ step: "signed_ping", ok: false, detail: message });
        return {
          reachable: false,
          needs_tunnel:
            code === "remote_unreachable" ||
            code === "unreachable_need_tunnel" ||
            code === "timeout" ||
            code === "connection_refused",
          code,
          message,
          ...(err instanceof RemoteProtocolError && err.extra?.server_time_ms !== undefined
            ? { server_time_ms: err.extra.server_time_ms }
            : {}),
          layers,
        };
      }
    }

    // 情况 B：配对前匿名连通探测（检测 TCP/TLS 可达性、拦截页特征与隐身 404）
    try {
      const res = await remoteHttpRequest({
        endpointUrl,
        path: "/api/remote/v1/rpc",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        timeoutMs: 8_000,
        maxResponseBytes: 64 * 1024,
        tlsCaOrPin: input.tls_ca_or_pin,
        lookupFn,
      });
      layers.push({ step: "tcp_tls", ok: true, detail: `网络可达（HTTP ${res.status}）` });
      const htmlErr = detectHtmlProxyError(res.headers["content-type"] ?? "", res.bodyText);
      if (htmlErr) {
        layers.push({ step: "service_check", ok: false, detail: htmlErr.message });
        return {
          reachable: false,
          needs_tunnel: false,
          code: htmlErr.code,
          message: htmlErr.message,
          layers,
        };
      }
      if (res.status === 404 && res.rawBody.length === 0) {
        layers.push({
          step: "service_check",
          ok: true,
          detail: "端口可达且符合海螺未认证静默 404 特征；可直接在目标机生成配对码完成配对（无需额外 Tunnel）",
        });
        return {
          reachable: true,
          needs_tunnel: false,
          code: "reachable",
          message: "目标端点网络可达，无需 Tunnel，可直接输入配对码进行配对",
          layers,
        };
      }
      layers.push({
        step: "service_check",
        ok: false,
        detail: `返回非预期响应（HTTP ${res.status}），请确认端口为海螺远程设备端口（默认 37422）`,
      });
      return {
        reachable: false,
        needs_tunnel: false,
        code: "wrong_service",
        message: `目标地址返回非预期 HTTP ${res.status}，可能不是海螺远程设备接口`,
        layers,
      };
    } catch (err) {
      const code = err instanceof EndpointPolicyError ? err.code : "unreachable_need_tunnel";
      const message = err instanceof Error ? err.message : String(err);
      layers.push({ step: "tcp_tls", ok: false, detail: message });
      return {
        reachable: false,
        needs_tunnel:
          code === "timeout" ||
          code === "connection_refused" ||
          code === "unreachable_need_tunnel" ||
          code === "dns_error",
        code: code === "timeout" || code === "connection_refused" ? "unreachable_need_tunnel" : code,
        message,
        guidance:
          "当前网络无法直连目标地址。请先核对目标机总闸是否已开启、监听网卡是否覆盖当前网段；若跨公网，建议长期场景优先使用 Tailscale/WireGuard 私有组网，临时外出可选用 ngrok 辅助 Skill。",
        layers,
      };
    }
  }

  // 配对阶段一（Commit + Reveal），在 A 侧本地独立计算 6 位 SAS 核对码供人工核对。
  async function startPairing(input: {
    endpoint_url: string;
    pairing_code: string;
    name?: string;
    tls_ca_or_pin?: string | null;
  }) {
    const endpointUrl = input.endpoint_url.trim();
    const pairingCode = input.pairing_code.trim();
    if (!pairingCode) throw new TypeError("请提供目标机生成的 8 位配对码");
    const self = identity.ensure();
    const ephA = generateX25519KeyPair();
    const nonceA = randomNonceBase64Url(16);
    const pollSecret = randomNonceBase64Url(24);
    const commitHash = computeCommitHash({
      sign_public_key: self.sign_public_key,
      eph_public_key: ephA.publicKey,
      nonce_a: nonceA,
    });

    const commitRes = await remoteHttpRequest({
      endpointUrl,
      path: "/api/remote/v1/pair/commit",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        peer_device_id: self.device_id,
        peer_name: self.device_name,
        pairing_code: pairingCode,
        commit_hash: commitHash,
        poll_secret_hash: sha256Hex(pollSecret),
      }),
      tlsCaOrPin: input.tls_ca_or_pin,
      lookupFn,
    });

    const htmlErr = detectHtmlProxyError(commitRes.headers["content-type"] ?? "", commitRes.bodyText);
    if (htmlErr) {
      throw new RemoteProtocolError(htmlErr.code, htmlErr.message);
    }
    if (commitRes.status === 404) {
      throw new RemoteProtocolError(
        "pairing_closed",
        "配对窗口未开启、配对码错误或已超过最大错误次数作废",
      );
    }
    const commitParsed = validateRpcResponse(JSON.parse(commitRes.bodyText));
    if (!commitParsed.ok) {
      throw new RemoteProtocolError(commitParsed.error.code, commitParsed.error.message);
    }
    const data = commitParsed.data as Record<string, unknown>;
    const pairRequestId = String(data.pair_request_id ?? "");
    const remoteDeviceId = String(data.device_id ?? "");
    const remoteDeviceName = String(data.device_name ?? "远程设备");
    const remoteSignPub = String(data.sign_public_key ?? "");
    const remoteEphPub = String(data.eph_public_key ?? "");
    const nonceB = String(data.nonce_b ?? "");
    if (!pairRequestId || !remoteDeviceId || !remoteSignPub || !remoteEphPub || !nonceB) {
      throw new RemoteProtocolError("invalid_payload", "对端配对 commit 响应缺少必要字段");
    }
    if (remoteDeviceId === self.device_id) {
      throw new RemoteProtocolError("invalid_payload", "不能与本机自身建立远程配对");
    }
    // 校验 3 条容量上限（若为已配对设备重配则不占新槽位）
    const existingPeer = store.remote.peers.getByRemoteDeviceId(remoteDeviceId);
    if (!existingPeer && store.remote.peers.list().length >= 3) {
      throw new RemoteProtocolError(
        "peer_limit_reached",
        "最多保存 3 个远程连接配置，请先删除或修改已有连接",
      );
    }

    const transcript = computePairTranscript({
      pair_request_id: pairRequestId,
      a_device_id: self.device_id,
      b_device_id: remoteDeviceId,
      a_sign_public_key: self.sign_public_key,
      b_sign_public_key: remoteSignPub,
      a_eph_public_key: ephA.publicKey,
      b_eph_public_key: remoteEphPub,
      nonce_a: nonceA,
      nonce_b: nonceB,
    });
    const revealSig = signEd25519(self.sign_private_key, transcript);

    const revealRes = await remoteHttpRequest({
      endpointUrl,
      path: "/api/remote/v1/pair/reveal",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pair_request_id: pairRequestId,
        poll_secret: pollSecret,
        sign_public_key: self.sign_public_key,
        eph_public_key: ephA.publicKey,
        nonce_a: nonceA,
        signature: revealSig,
      }),
      tlsCaOrPin: input.tls_ca_or_pin,
      lookupFn,
    });
    if (revealRes.status !== 200) {
      throw new RemoteProtocolError("pairing_rejected", `配对揭示阶段失败（HTTP ${revealRes.status}）`);
    }
    const revealParsed = validateRpcResponse(JSON.parse(revealRes.bodyText));
    if (!revealParsed.ok) {
      throw new RemoteProtocolError(revealParsed.error.code, revealParsed.error.message);
    }

    // A 侧本地独立计算 6 位 SAS（不从网络读取 B 计算的值！）
    const sasCode = computeSasCode({
      pairing_code: pairingCode,
      a_device_id: self.device_id,
      b_device_id: remoteDeviceId,
      a_sign_public_key: self.sign_public_key,
      b_sign_public_key: remoteSignPub,
      a_eph_public_key: ephA.publicKey,
      b_eph_public_key: remoteEphPub,
      nonce_a: nonceA,
      nonce_b: nonceB,
    });
    const pairingSessionId = `ps-${randomUUID()}`;
    pairingSessions.set(pairingSessionId, {
      pairing_session_id: pairingSessionId,
      endpoint_url: endpointUrl,
      tls_ca_or_pin: input.tls_ca_or_pin?.trim() || null,
      name: input.name?.trim() || remoteDeviceName,
      pairing_code: pairingCode,
      pair_request_id: pairRequestId,
      poll_secret: pollSecret,
      eph_a_private_key: ephA.privateKey,
      eph_a_public_key: ephA.publicKey,
      nonce_a: nonceA,
      nonce_b: nonceB,
      remote_device_id: remoteDeviceId,
      remote_device_name: remoteDeviceName,
      remote_sign_public_key: remoteSignPub,
      remote_eph_public_key: remoteEphPub,
      sas_code: sasCode,
      created_at: now(),
    });
    return {
      pairing_session_id: pairingSessionId,
      status: "waiting_approval" as const,
      sas_code: sasCode,
      remote_device_id: remoteDeviceId,
      remote_device_name: remoteDeviceName,
    };
  }

  // 配对阶段二 & 三（POST pair/poll 领取批准 + 本地派生密钥 + 发送 pair.confirm 激活授权）。
  async function pollPairing(pairingSessionId: string) {
    const session = pairingSessions.get(pairingSessionId);
    if (!session) {
      throw new RemoteProtocolError("pairing_expired", "配对会话不存在或已过期，请重新发起配对");
    }
    const pollRes = await remoteHttpRequest({
      endpointUrl: session.endpoint_url,
      path: "/api/remote/v1/pair/poll",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pair_request_id: session.pair_request_id,
        poll_secret: session.poll_secret,
      }),
      tlsCaOrPin: session.tls_ca_or_pin,
      lookupFn,
    });
    if (pollRes.status === 404) {
      pairingSessions.delete(pairingSessionId);
      return { status: "expired" as const };
    }
    const parsed = validateRpcResponse(JSON.parse(pollRes.bodyText));
    if (!parsed.ok) {
      throw new RemoteProtocolError(parsed.error.code, parsed.error.message);
    }
    const data = isPlainObject(parsed.data) ? parsed.data : {};
    const status = String(data.status ?? "expired");
    if (status === "waiting_approval") {
      return { status: "waiting_approval" as const, sas_code: session.sas_code };
    }
    if (status === "rejected" || status === "expired") {
      pairingSessions.delete(pairingSessionId);
      return { status: status as "rejected" | "expired" };
    }
    if (status !== "approved") {
      throw new RemoteProtocolError("invalid_payload", `未知配对状态：${status}`);
    }

    const grantGeneration = Number(data.grant_generation);
    const signature = String(data.signature ?? "");
    const self = identity.ensure();
    const approvalPayload = `conch/t9/v1/approved|${session.pair_request_id}|${self.device_id}|${session.remote_device_id}|${grantGeneration}`;
    if (!verifyEd25519(session.remote_sign_public_key, approvalPayload, signature)) {
      throw new RemoteProtocolError("signature_invalid", "目标机配对批准签名校验失败");
    }

    const keys = deriveDirectionKeys({
      my_eph_private_key: session.eph_a_private_key,
      peer_eph_public_key: session.remote_eph_public_key,
      a_device_id: self.device_id,
      b_device_id: session.remote_device_id,
      grant_generation: grantGeneration,
      nonce_a: session.nonce_a,
      nonce_b: session.nonce_b,
    });

    // 阶段三：发起签名加密的 pair.confirm 完成密钥确认并激活 B 侧授权
    const confirmed = await callRpcWithKey<{
      activated: boolean;
      permissions: RemotePermissions;
      agents: Agent[];
    }>({
      endpointUrl: session.endpoint_url,
      tlsCaOrPin: session.tls_ca_or_pin,
      remoteDeviceId: session.remote_device_id,
      remoteSignPublicKey: session.remote_sign_public_key,
      grantGeneration,
      keyA2B: keys.key_a2b,
      keyB2A: keys.key_b2a,
      action: "pair.confirm",
      params: { grant_generation: grantGeneration },
    });

    const t = now();
    const peer = store.remote.peers.upsertPaired({
      name: session.name,
      endpoint_url: session.endpoint_url,
      remote_device_id: session.remote_device_id,
      remote_sign_public_key: session.remote_sign_public_key,
      grant_generation: grantGeneration,
      tls_ca_or_pin: session.tls_ca_or_pin,
      permissions: confirmed.permissions,
      agents: confirmed.agents,
      now: t,
    });
    peerSecrets.set(peer.id, {
      ...keys,
      grant_generation: grantGeneration,
      updated_at: t,
    });
    pairingSessions.delete(pairingSessionId);
    return { status: "approved" as const, peer };
  }

  return {
    probe,
    startPairing,
    pollPairing,
    callPeerRpc,
  };
}

export type RemoteClient = ReturnType<typeof createRemoteClient>;
