import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_WORKBUDDY_API_BASE_URL,
  DEFAULT_WORKBUDDY_REDIRECT_URI,
  type WorkBuddyAppConfig,
  type WorkBuddyConfigInput,
  type WorkBuddyCredentialsSnapshot,
  type WorkBuddySafeConfig,
  type WorkBuddyTokenSet,
} from "./types.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export interface WorkBuddyCredentialStore {
  readonly file: string;
  read(): WorkBuddyCredentialsSnapshot | null;
  readSafe(): WorkBuddySafeConfig & {
    has_access_token: boolean;
    has_refresh_token: boolean;
    expires_at: number | null;
    scope: string | null;
    open_id: string | null;
  };
  saveAppConfig(input: WorkBuddyConfigInput): WorkBuddyCredentialsSnapshot;
  saveTokens(tokens: WorkBuddyTokenSet): WorkBuddyCredentialsSnapshot;
  clearTokens(): WorkBuddyCredentialsSnapshot | null;
  reset(): void;
  sanitize(text: string): string;
}

export function ensureWorkBuddyPrivateDirectory(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("WorkBuddy 私有凭据目录不可用");
  }
  if (platform !== "win32") chmodSync(directory, 0o700);
}

export function normalizeApiBaseUrl(raw?: string | null): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  const candidate = value || DEFAULT_WORKBUDDY_API_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new TypeError("api_base_url 必须是有效的 URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TypeError("api_base_url 不能包含账号密码、查询参数或片段");
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new TypeError("api_base_url 必须使用 https://（仅本机回环联调允许 http://127.0.0.1 或 localhost）");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

export function normalizeRedirectUri(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TypeError("redirect_uri 不能为空");
  }
  const trimmed = raw.trim();
  if (trimmed.length > 512) {
    throw new TypeError("redirect_uri 长度不能超过 512 字符");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError("redirect_uri 必须是有效的 URL");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new TypeError("redirect_uri 不能包含账号密码或片段");
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new TypeError("redirect_uri 必须为 https:// 或本机回环 http://127.0.0.1:<端口>/...");
  }
  return parsed.toString();
}

function validateAppConfig(
  input: WorkBuddyConfigInput,
  existing: WorkBuddyAppConfig | null,
): WorkBuddyAppConfig {
  const clientId = typeof input?.client_id === "string" ? input.client_id.trim() : "";
  if (!clientId || clientId.length > 256 || /[\u0000-\u001f\u007f\s]/.test(clientId)) {
    throw new TypeError("client_id 必须为不含空白字符的非空字符串");
  }
  const rawSecret = typeof input?.client_secret === "string" ? input.client_secret.trim() : "";
  const clientSecret =
    rawSecret || (existing && existing.client_id === clientId ? existing.client_secret : "");
  if (!clientSecret || clientSecret.length > 512 || /[\u0000-\u001f\u007f]/.test(clientSecret)) {
    throw new TypeError("client_secret 不能为空（首次配置或更换 client_id 时必须填写）");
  }
  const redirectUri = normalizeRedirectUri(input.redirect_uri);
  const apiBaseUrl = normalizeApiBaseUrl(input.api_base_url);
  return {
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    api_base_url: apiBaseUrl,
  };
}

function parseSnapshot(raw: unknown): WorkBuddyCredentialsSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== 1) throw new Error("invalid");
  let app: WorkBuddyAppConfig | null = null;
  if (obj.app !== null && obj.app !== undefined) {
    if (typeof obj.app !== "object" || Array.isArray(obj.app)) throw new Error("invalid");
    const a = obj.app as Record<string, unknown>;
    if (
      typeof a.client_id !== "string" ||
      !a.client_id.trim() ||
      typeof a.client_secret !== "string" ||
      !a.client_secret.trim() ||
      typeof a.redirect_uri !== "string" ||
      !a.redirect_uri.trim()
    ) {
      throw new Error("invalid");
    }
    app = {
      client_id: a.client_id.trim(),
      client_secret: a.client_secret.trim(),
      redirect_uri: normalizeRedirectUri(a.redirect_uri),
      api_base_url: normalizeApiBaseUrl(
        typeof a.api_base_url === "string" ? a.api_base_url : DEFAULT_WORKBUDDY_API_BASE_URL,
      ),
    };
  }
  let tokens: WorkBuddyTokenSet | null = null;
  if (obj.tokens !== null && obj.tokens !== undefined) {
    if (typeof obj.tokens !== "object" || Array.isArray(obj.tokens)) throw new Error("invalid");
    const t = obj.tokens as Record<string, unknown>;
    if (
      typeof t.access_token !== "string" ||
      !t.access_token.trim() ||
      typeof t.expires_at !== "number" ||
      !Number.isFinite(t.expires_at)
    ) {
      throw new Error("invalid");
    }
    tokens = {
      access_token: t.access_token,
      refresh_token:
        typeof t.refresh_token === "string" && t.refresh_token.trim()
          ? t.refresh_token
          : null,
      expires_at: t.expires_at,
      scope: typeof t.scope === "string" ? t.scope : "",
      open_id: typeof t.open_id === "string" && t.open_id.trim() ? t.open_id.trim() : null,
      token_type: typeof t.token_type === "string" && t.token_type.trim() ? t.token_type.trim() : "Bearer",
      updated_at:
        typeof t.updated_at === "number" && Number.isFinite(t.updated_at)
          ? t.updated_at
          : Date.now(),
    };
  }
  const updatedAt =
    typeof obj.updated_at === "number" && Number.isFinite(obj.updated_at)
      ? obj.updated_at
      : Date.now();
  return { format: 1, app, tokens, updated_at: updatedAt };
}

/** WorkBuddy 开放平台应用凭据与 OAuth 令牌只保存在插件私有目录（0o600）；严禁向前端或日志泄露 secret/token。 */
export function createWorkBuddyCredentialStore(
  directory: string,
  {
    now = Date.now,
    platform = process.platform,
  }: { now?: () => number; platform?: NodeJS.Platform } = {},
): WorkBuddyCredentialStore {
  const file = join(directory, "credentials.json");

  function read(): WorkBuddyCredentialsSnapshot | null {
    try {
      ensureWorkBuddyPrivateDirectory(directory, platform);
      if (!existsSync(file)) return null;
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("invalid");
      const parsed = parseSnapshot(JSON.parse(readFileSync(file, "utf8")));
      if (platform !== "win32") chmodSync(file, 0o600);
      return parsed;
    } catch {
      throw new Error("WorkBuddy 凭据文件读取失败，请检查配置或重新授权");
    }
  }

  function write(snapshot: WorkBuddyCredentialsSnapshot): void {
    let temporary: string | undefined;
    try {
      ensureWorkBuddyPrivateDirectory(directory, platform);
      temporary = join(directory, `.credentials-${randomUUID()}.tmp`);
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(descriptor, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
      } finally {
        closeSync(descriptor);
      }
      if (platform !== "win32") chmodSync(temporary, 0o600);
      renameSync(temporary, file);
      if (platform !== "win32") chmodSync(file, 0o600);
    } catch {
      throw new Error("WorkBuddy 凭据保存失败");
    } finally {
      if (temporary) rmSync(temporary, { force: true });
    }
  }

  function readSafe() {
    let snapshot: WorkBuddyCredentialsSnapshot | null = null;
    try {
      snapshot = read();
    } catch {
      snapshot = null;
    }
    const app = snapshot?.app ?? null;
    const tokens = snapshot?.tokens ?? null;
    return {
      configured: Boolean(app),
      client_id: app?.client_id ?? "",
      has_client_secret: Boolean(app?.client_secret),
      redirect_uri: app?.redirect_uri ?? DEFAULT_WORKBUDDY_REDIRECT_URI,
      api_base_url: app?.api_base_url ?? DEFAULT_WORKBUDDY_API_BASE_URL,
      has_access_token: Boolean(tokens?.access_token),
      has_refresh_token: Boolean(tokens?.refresh_token),
      expires_at: tokens?.expires_at ?? null,
      scope: tokens?.scope || null,
      open_id: tokens?.open_id ?? null,
    };
  }

  return {
    file,
    read,
    readSafe,
    saveAppConfig(input: WorkBuddyConfigInput): WorkBuddyCredentialsSnapshot {
      let existing: WorkBuddyCredentialsSnapshot | null = null;
      try {
        existing = read();
      } catch {
        existing = null;
      }
      const nextApp = validateAppConfig(input, existing?.app ?? null);
      const identityChanged =
        existing?.app != null &&
        (existing.app.client_id !== nextApp.client_id ||
          existing.app.api_base_url !== nextApp.api_base_url);
      const next: WorkBuddyCredentialsSnapshot = {
        format: 1,
        app: nextApp,
        tokens: identityChanged ? null : (existing?.tokens ?? null),
        updated_at: now(),
      };
      write(next);
      return next;
    },
    saveTokens(tokens: WorkBuddyTokenSet): WorkBuddyCredentialsSnapshot {
      const existing = read();
      if (!existing?.app) {
        throw new Error("请先保存 WorkBuddy 开放平台应用凭据");
      }
      const next: WorkBuddyCredentialsSnapshot = {
        format: 1,
        app: existing.app,
        tokens: {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
          expires_at: tokens.expires_at,
          scope: tokens.scope,
          open_id: tokens.open_id,
          token_type: tokens.token_type || "Bearer",
          updated_at: tokens.updated_at ?? now(),
        },
        updated_at: now(),
      };
      write(next);
      return next;
    },
    clearTokens(): WorkBuddyCredentialsSnapshot | null {
      const existing = read();
      if (!existing) return null;
      const next: WorkBuddyCredentialsSnapshot = {
        format: 1,
        app: existing.app,
        tokens: null,
        updated_at: now(),
      };
      write(next);
      return next;
    },
    reset(): void {
      try {
        rmSync(file, { force: true });
      } catch {
        throw new Error("WorkBuddy 凭据重置失败");
      }
    },
    sanitize(text: string): string {
      let out = String(text ?? "");
      try {
        const snapshot = read();
        const secrets = [
          snapshot?.app?.client_secret,
          snapshot?.tokens?.access_token,
          snapshot?.tokens?.refresh_token,
        ];
        for (const secret of secrets) {
          if (secret && secret.length >= 4) {
            out = out.replaceAll(secret, "[已隐藏]");
          }
        }
      } catch {
        /* 无法读取凭据文件时仍做控制字符清洗 */
      }
      return out.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    },
  };
}
