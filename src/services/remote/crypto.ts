import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";

export const REMOTE_PROTOCOL_VERSION = 1;
export const REPLAY_WINDOW_MS = 5 * 60 * 1000;
const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export interface KeyPairBase64 {
  publicKey: string;
  privateKey: string;
}

export interface DirectionKeys {
  key_a2b: string;
  key_b2a: string;
}

export interface EncryptedEnvelope {
  v: 1;
  iv: string;
  ct: string;
  tag: string;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length)
    return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function generateEd25519KeyPair(): KeyPairBase64 {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
}

export function generateX25519KeyPair(): KeyPairBase64 {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
}

export function publicKeyFingerprint(publicKeyBase64: string): string {
  return sha256Hex(Buffer.from(publicKeyBase64, "base64")).slice(0, 16);
}

export function generatePairingCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length];
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

export function normalizePairingCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function randomNonceBase64Url(size = 16): string {
  return randomBytes(size).toString("base64url");
}

export function signEd25519(privateKeyBase64: string, message: string | Buffer): string {
  const key = createPrivateKey({
    key: Buffer.from(privateKeyBase64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return sign(null, typeof message === "string" ? Buffer.from(message, "utf8") : message, key).toString("base64");
}

export function verifyEd25519(
  publicKeyBase64: string,
  message: string | Buffer,
  signatureBase64: string,
): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKeyBase64, "base64"),
      format: "der",
      type: "spki",
    });
    return verify(
      null,
      typeof message === "string" ? Buffer.from(message, "utf8") : message,
      key,
      Buffer.from(signatureBase64, "base64"),
    );
  } catch {
    return false;
  }
}

export function computeCommitHash(input: {
  sign_public_key: string;
  eph_public_key: string;
  nonce_a: string;
}): string {
  return sha256Hex(
    `conch/t9/v1/commit|${input.sign_public_key}|${input.eph_public_key}|${input.nonce_a}`,
  );
}

export function computePairTranscript(input: {
  pair_request_id: string;
  a_device_id: string;
  b_device_id: string;
  a_sign_public_key: string;
  b_sign_public_key: string;
  a_eph_public_key: string;
  b_eph_public_key: string;
  nonce_a: string;
  nonce_b: string;
}): string {
  return sha256Hex(
    [
      "conch/t9/v1/transcript",
      input.pair_request_id,
      input.a_device_id,
      input.b_device_id,
      input.a_sign_public_key,
      input.b_sign_public_key,
      input.a_eph_public_key,
      input.b_eph_public_key,
      input.nonce_a,
      input.nonce_b,
    ].join("|"),
  );
}

// 两端各自在本地独立计算 6 位 SAS 核对码（绑定配对码、双方随机量、长期公钥与临时公钥）。
export function computeSasCode(input: {
  pairing_code: string;
  a_device_id: string;
  b_device_id: string;
  a_sign_public_key: string;
  b_sign_public_key: string;
  a_eph_public_key: string;
  b_eph_public_key: string;
  nonce_a: string;
  nonce_b: string;
}): string {
  const ikm = Buffer.from(normalizePairingCode(input.pairing_code), "utf8");
  const salt = Buffer.from(`${input.nonce_a}|${input.nonce_b}`, "utf8");
  const info = Buffer.from(
    [
      "conch/t9/v1/sas",
      input.a_device_id,
      input.b_device_id,
      input.a_sign_public_key,
      input.b_sign_public_key,
      input.a_eph_public_key,
      input.b_eph_public_key,
    ].join("|"),
    "utf8",
  );
  const derived = Buffer.from(hkdfSync("sha256", ikm, salt, info, 4));
  const value = derived.readUInt32BE(0) % 1_000_000;
  return String(value).padStart(6, "0");
}

export function deriveDirectionKeys(input: {
  my_eph_private_key: string;
  peer_eph_public_key: string;
  a_device_id: string;
  b_device_id: string;
  grant_generation: number;
  nonce_a: string;
  nonce_b: string;
}): DirectionKeys {
  const priv = createPrivateKey({
    key: Buffer.from(input.my_eph_private_key, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const pub = createPublicKey({
    key: Buffer.from(input.peer_eph_public_key, "base64"),
    format: "der",
    type: "spki",
  });
  const shared = diffieHellman({ privateKey: priv, publicKey: pub });
  const salt = Buffer.from(`${input.nonce_a}|${input.nonce_b}`, "utf8");
  const baseInfo = `conch/t9/v1/keys|${input.a_device_id}|${input.b_device_id}|${input.grant_generation}`;
  const keyA2B = Buffer.from(
    hkdfSync("sha256", shared, salt, Buffer.from(`${baseInfo}|a2b`, "utf8"), 32),
  ).toString("base64");
  const keyB2A = Buffer.from(
    hkdfSync("sha256", shared, salt, Buffer.from(`${baseInfo}|b2a`, "utf8"), 32),
  ).toString("base64");
  return { key_a2b: keyA2B, key_b2a: keyB2A };
}

export function buildRequestCanonical(input: {
  method: string;
  path: string;
  peer_device_id: string;
  target_device_id: string;
  grant_generation: number;
  timestamp: number;
  nonce: string;
  body_sha256: string;
}): string {
  return [
    "REQ",
    String(REMOTE_PROTOCOL_VERSION),
    input.method.toUpperCase(),
    input.path,
    input.peer_device_id,
    input.target_device_id,
    String(input.grant_generation),
    String(input.timestamp),
    input.nonce,
    input.body_sha256,
  ].join("\n");
}

export function buildResponseCanonical(input: {
  method: string;
  path: string;
  responder_device_id: string;
  peer_device_id: string;
  grant_generation: number;
  req_nonce: string;
  http_status: number;
  body_sha256: string;
}): string {
  return [
    "RES",
    String(REMOTE_PROTOCOL_VERSION),
    input.method.toUpperCase(),
    input.path,
    input.responder_device_id,
    input.peer_device_id,
    String(input.grant_generation),
    input.req_nonce,
    String(input.http_status),
    input.body_sha256,
  ].join("\n");
}

export function buildRequestAad(input: {
  peer_device_id: string;
  target_device_id: string;
  grant_generation: number;
  timestamp: number;
  nonce: string;
}): Buffer {
  return Buffer.from(
    `REQ|${REMOTE_PROTOCOL_VERSION}|${input.peer_device_id}|${input.target_device_id}|${input.grant_generation}|${input.timestamp}|${input.nonce}`,
    "utf8",
  );
}

export function buildResponseAad(input: {
  responder_device_id: string;
  peer_device_id: string;
  grant_generation: number;
  req_nonce: string;
  http_status: number;
}): Buffer {
  return Buffer.from(
    `RES|${REMOTE_PROTOCOL_VERSION}|${input.responder_device_id}|${input.peer_device_id}|${input.grant_generation}|${input.req_nonce}|${input.http_status}`,
    "utf8",
  );
}

export function encryptPayload(
  keyBase64: string,
  plaintext: unknown,
  aad: Buffer,
): EncryptedEnvelope {
  const key = Buffer.from(keyBase64, "base64");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const encoded = Buffer.from(JSON.stringify(plaintext), "utf8");
  const ct = Buffer.concat([cipher.update(encoded), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    iv: iv.toString("base64"),
    ct: ct.toString("base64"),
    tag: tag.toString("base64"),
  };
}

export function decryptPayload(
  keyBase64: string,
  envelope: EncryptedEnvelope,
  aad: Buffer,
): unknown {
  const key = Buffer.from(keyBase64, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const ct = Buffer.from(envelope.ct, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("密文参数长度无效");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  return JSON.parse(plain);
}

// 重放保护：校验 ±5 分钟窗口 + 拒收早于进程启动的旧时间戳 + 内存上限 10,000 条去重。
export class NonceReplayGuard {
  private readonly seen = new Map<string, number>();
  private readonly bootEpochMs: number;
  private readonly maxEntries: number;
  private readonly windowMs: number;

  constructor(options?: {
    bootEpochMs?: number;
    maxEntries?: number;
    windowMs?: number;
  }) {
    this.bootEpochMs = options?.bootEpochMs ?? Date.now();
    this.maxEntries = options?.maxEntries ?? 10_000;
    this.windowMs = options?.windowMs ?? REPLAY_WINDOW_MS;
  }

  checkAndRemember(
    peerId: string,
    nonce: string,
    timestampMs: number,
    nowMs = Date.now(),
  ): { ok: true } | { ok: false; reason: "timestamp_out_of_window" | "before_boot_epoch" | "nonce_reused" } {
    if (
      !Number.isSafeInteger(timestampMs) ||
      Math.abs(nowMs - timestampMs) > this.windowMs
    ) {
      return { ok: false, reason: "timestamp_out_of_window" };
    }
    // 防重启后 5 分钟窗口内重放：拒收早于当前进程启动时间 2 秒以上的旧时间戳请求。
    if (timestampMs < this.bootEpochMs - 2000) {
      return { ok: false, reason: "before_boot_epoch" };
    }
    this.prune(nowMs);
    const key = `${peerId}:${nonce}`;
    if (this.seen.has(key)) {
      return { ok: false, reason: "nonce_reused" };
    }
    if (this.seen.size >= this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey !== undefined) this.seen.delete(oldestKey);
    }
    this.seen.set(key, nowMs + this.windowMs);
    return { ok: true };
  }

  private prune(nowMs: number) {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= nowMs) this.seen.delete(key);
      else break;
    }
  }
}
