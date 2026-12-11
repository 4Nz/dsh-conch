import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import {
  generateEd25519KeyPair,
  publicKeyFingerprint,
  type DirectionKeys,
} from "./crypto.js";

function atomicWritePrivate(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export interface DeviceIdentity {
  format: 1;
  device_id: string;
  device_name: string;
  sign_public_key: string;
  sign_private_key: string;
  key_fingerprint: string;
  created_at: number;
}

export interface StoredSecretRecord extends DirectionKeys {
  grant_generation: number;
  updated_at: number;
}

export interface SecretPermissionCheck {
  path: string;
  exists: boolean;
  ok: boolean;
  platform: NodeJS.Platform;
  note: string;
}

export function checkPrivateFilePermission(path: string): SecretPermissionCheck {
  try {
    const info = statSync(path);
    if (process.platform === "win32") {
      return {
        path,
        exists: true,
        ok: true,
        platform: process.platform,
        note: "Windows 下依赖当前用户目录 ACL 保护密钥文件，请勿将 $DSH_HOME 放入公共或网盘同步目录。",
      };
    }
    const mode = info.mode & 0o777;
    const ok = (mode & 0o077) === 0;
    return {
      path,
      exists: true,
      ok,
      platform: process.platform,
      note: ok
        ? `权限正常（0${mode.toString(8)}）`
        : `权限过宽（0${mode.toString(8)}），建议收紧为 0600`,
    };
  } catch {
    return {
      path,
      exists: false,
      ok: true,
      platform: process.platform,
      note: "尚未生成密钥文件",
    };
  }
}

export function createDeviceIdentityStore(
  dataDir: string,
  options?: { now?: () => number; defaultName?: string },
) {
  const file = join(dataDir, "device-identity.json");
  const now = options?.now ?? Date.now;
  let cached: DeviceIdentity | null = null;

  function load(): DeviceIdentity | null {
    if (cached) return cached;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<DeviceIdentity>;
      if (
        parsed.format !== 1 ||
        typeof parsed.device_id !== "string" ||
        !parsed.device_id.trim() ||
        typeof parsed.sign_public_key !== "string" ||
        typeof parsed.sign_private_key !== "string"
      ) {
        return null;
      }
      cached = {
        format: 1,
        device_id: parsed.device_id,
        device_name:
          typeof parsed.device_name === "string" && parsed.device_name.trim()
            ? parsed.device_name.trim()
            : hostname() || "本机",
        sign_public_key: parsed.sign_public_key,
        sign_private_key: parsed.sign_private_key,
        key_fingerprint:
          typeof parsed.key_fingerprint === "string" && parsed.key_fingerprint
            ? parsed.key_fingerprint
            : publicKeyFingerprint(parsed.sign_public_key),
        created_at:
          typeof parsed.created_at === "number" ? parsed.created_at : now(),
      };
      return cached;
    } catch {
      return null;
    }
  }

  function persist(identity: DeviceIdentity): DeviceIdentity {
    atomicWritePrivate(file, `${JSON.stringify(identity, null, 2)}\n`);
    cached = identity;
    return identity;
  }

  return {
    file,
    ensure(): DeviceIdentity {
      const existing = load();
      if (existing) return existing;
      const kp = generateEd25519KeyPair();
      const identity: DeviceIdentity = {
        format: 1,
        device_id: `dev-${randomUUID()}`,
        device_name: (options?.defaultName ?? hostname() ?? "本机").slice(0, 60),
        sign_public_key: kp.publicKey,
        sign_private_key: kp.privateKey,
        key_fingerprint: publicKeyFingerprint(kp.publicKey),
        created_at: now(),
      };
      return persist(identity);
    },
    setName(name: string): DeviceIdentity {
      const trimmed = name.trim();
      if (!trimmed || trimmed.length > 100) {
        throw new TypeError("本机展示名需为 1～100 字符");
      }
      const current = this.ensure();
      return persist({ ...current, device_name: trimmed });
    },
    resetIdentity(): DeviceIdentity {
      const prevName = load()?.device_name ?? options?.defaultName ?? hostname() ?? "本机";
      const kp = generateEd25519KeyPair();
      const identity: DeviceIdentity = {
        format: 1,
        device_id: `dev-${randomUUID()}`,
        device_name: prevName.slice(0, 60),
        sign_public_key: kp.publicKey,
        sign_private_key: kp.privateKey,
        key_fingerprint: publicKeyFingerprint(kp.publicKey),
        created_at: now(),
      };
      return persist(identity);
    },
    permissionCheck: () => checkPrivateFilePermission(file),
  };
}

export function createSecretKeyringStore(dataDir: string, fileName: string) {
  const file = join(dataDir, fileName);

  function readAll(): Record<string, StoredSecretRecord> {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        format?: number;
        entries?: Record<string, StoredSecretRecord>;
      };
      if (parsed?.format !== 1 || !parsed.entries || typeof parsed.entries !== "object") {
        return {};
      }
      return parsed.entries;
    } catch {
      return {};
    }
  }

  function writeAll(entries: Record<string, StoredSecretRecord>) {
    atomicWritePrivate(file, `${JSON.stringify({ format: 1, entries }, null, 2)}\n`);
  }

  return {
    file,
    get(id: string, expectedGeneration?: number): StoredSecretRecord | null {
      const entries = readAll();
      const record = entries[id] ?? null;
      if (!record) return null;
      if (
        expectedGeneration !== undefined &&
        record.grant_generation !== expectedGeneration
      ) {
        return null;
      }
      return record;
    },
    set(id: string, record: StoredSecretRecord): void {
      const entries = readAll();
      entries[id] = record;
      writeAll(entries);
    },
    delete(id: string): boolean {
      const entries = readAll();
      if (!(id in entries)) return false;
      delete entries[id];
      writeAll(entries);
      return true;
    },
    // 清理已撤销或孤儿密钥，保证 SQLite 与独立密钥文件幂等收敛。
    gc(validIds: Set<string>): number {
      const entries = readAll();
      let removed = 0;
      for (const id of Object.keys(entries)) {
        if (!validIds.has(id)) {
          delete entries[id];
          removed += 1;
        }
      }
      if (removed > 0) writeAll(entries);
      return removed;
    },
    permissionCheck: () => checkPrivateFilePermission(file),
  };
}
