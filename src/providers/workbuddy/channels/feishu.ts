import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  WorkBuddyApiError,
  type WorkBuddyChannelDiscovery,
  type WorkBuddyConnectionTestResult,
  type WorkBuddyMessage,
} from "../types.js";
import type {
  WorkBuddyChannelSendResult,
  WorkBuddyChannelTransport,
} from "./types.js";

export interface CliRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type CliRunner = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<CliRunResult>;

export interface FeishuChannelOptions {
  homeDir?: string;
  workbuddySettingsFile?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
  runCli?: CliRunner;
  now?: () => number;
  probeTimeoutMs?: number;
  probePollIntervalMs?: number;
}

const DEFAULT_CLI_TIMEOUT_MS = 20_000;
const DEFAULT_PROBE_TIMEOUT_MS = 45_000;
const DEFAULT_PROBE_POLL_MS = 2_000;

function defaultRunCli(
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<CliRunResult> {
  return new Promise((resolve) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    let settled = false;
    const child = execFile(
      command,
      [...args],
      {
        env: cleanEnv,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        signal: options?.signal,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (settled) return;
        settled = true;
        const err = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        const timedOut = Boolean(err?.killed || err?.name === "AbortError");
        const exitCode =
          err === null
            ? 0
            : typeof err.code === "number"
              ? err.code
              : 1;
        resolve({
          code: exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          timedOut,
        });
      },
    );
    child.on("error", () => {
      if (settled) return;
      settled = true;
      resolve({ code: null, stdout: "", stderr: "spawn error", timedOut: false });
    });
  });
}

export function resolveLarkCliCommand({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  existsFile = existsSync,
}: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
} = {}): string | null {
  const explicit = env.DSH_LARK_CLI_BIN?.trim();
  if (explicit) return existsFile(explicit) ? explicit : null;

  const binNames = platform === "win32" ? ["lark-cli.exe", "lark-cli.cmd"] : ["lark-cli"];
  const pathDirs = (env.PATH ?? "")
    .split(platform === "win32" ? ";" : ":")
    .map((d) => d.trim())
    .filter(Boolean);
  const candidates: string[] = [];
  for (const dir of pathDirs) {
    for (const name of binNames) candidates.push(join(dir, name));
  }
  if (platform !== "win32") {
    candidates.push(
      "/opt/homebrew/bin/lark-cli",
      "/usr/local/bin/lark-cli",
      join(homeDir, ".local", "bin", "lark-cli"),
      join(homeDir, ".npm-global", "bin", "lark-cli"),
    );
  } else {
    candidates.push(
      join(homeDir, ".local", "bin", "lark-cli.exe"),
      join(homeDir, "AppData", "Roaming", "npm", "lark-cli.cmd"),
    );
  }
  for (const file of candidates) {
    try {
      if (existsFile(file)) return file;
    } catch {
      /* 忽略无权限路径 */
    }
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function safeFeishuAppId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("$wbEncrypted")) return null;
  if (!/^cli_[A-Za-z0-9_-]{6,64}$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * 严格只读提取 ~/.workbuddy/settings.json 中飞书通道的非敏感状态与 appId；
 * 绝不读取、存储、日志输出或返回任何 appSecret / encryptKey / verificationToken / webhookUrl。
 */
export function inspectWorkBuddyFeishuChannel(settingsFile: string): {
  found: boolean;
  enabled: boolean;
  connection_mode: string | null;
  app_id: string | null;
  settings_exists: boolean;
} {
  if (!existsSync(settingsFile)) {
    return {
      found: false,
      enabled: false,
      connection_mode: null,
      app_id: null,
      settings_exists: false,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsFile, "utf8"));
  } catch {
    return {
      found: false,
      enabled: false,
      connection_mode: null,
      app_id: null,
      settings_exists: true,
    };
  }
  const claw = asRecord(asRecord(parsed).claw);
  const users = asRecord(claw.users);
  let fallback: {
    found: boolean;
    enabled: boolean;
    connection_mode: string | null;
    app_id: string | null;
    settings_exists: boolean;
  } | null = null;

  for (const userEntry of Object.values(users)) {
    const channels = asRecord(asRecord(userEntry).channels);
    if (!Object.prototype.hasOwnProperty.call(channels, "feishu")) continue;
    const feishu = asRecord(channels.feishu);
    const enabled = feishu.enabled === true;
    const connectionMode =
      typeof feishu.connectionMode === "string" && feishu.connectionMode.trim()
        ? feishu.connectionMode.trim()
        : null;
    const modeConfigs = asRecord(feishu.modeConfigs);
    const activeModeConfig = connectionMode ? asRecord(modeConfigs[connectionMode]) : {};
    const webhookConfig = asRecord(modeConfigs.webhook);
    const wsConfig = asRecord(modeConfigs.websocket);
    // 严格只挑白名单字段（appId / channelId），绝不接触 secret/encryptKey/verificationToken。
    const appId =
      safeFeishuAppId(feishu.appId) ??
      safeFeishuAppId(feishu.channelId) ??
      safeFeishuAppId(activeModeConfig.appId) ??
      safeFeishuAppId(activeModeConfig.channelId) ??
      safeFeishuAppId(webhookConfig.appId) ??
      safeFeishuAppId(wsConfig.appId);
    const candidate = {
      found: true,
      enabled,
      connection_mode: connectionMode,
      app_id: appId,
      settings_exists: true,
    };
    if (enabled) return candidate;
    fallback ??= candidate;
  }

  return (
    fallback ?? {
      found: false,
      enabled: false,
      connection_mode: null,
      app_id: null,
      settings_exists: true,
    }
  );
}

function parseJsonFromOutput(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function resolveCardLinkUrl(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  const obj = asRecord(raw);
  for (const key of ["url", "pcUrl", "pc_url", "androidUrl", "android_url", "iosUrl", "ios_url"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

const INLINE_CARD_TAGS = new Set(["plain_text", "code_span", "link", "a", "br", "at", "img", "image"]);

function renderInlineCardNode(node: unknown): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object" || Array.isArray(node)) return "";
  const obj = node as Record<string, unknown>;
  const tag = typeof obj.tag === "string" ? obj.tag.toLowerCase() : "";
  const prop = asRecord(obj.property);

  if (tag === "br") return "\n";

  if (tag === "plain_text") {
    const content =
      typeof prop.content === "string"
        ? prop.content
        : typeof obj.content === "string"
          ? obj.content
          : typeof obj.text === "string"
            ? obj.text
            : "";
    return content;
  }

  if (tag === "code_span") {
    const content =
      typeof prop.content === "string"
        ? prop.content
        : typeof obj.content === "string"
          ? obj.content
          : typeof obj.text === "string"
            ? obj.text
            : "";
    return content ? `\`${content}\`` : "";
  }

  if (tag === "link" || tag === "a") {
    const rawLabel =
      typeof prop.content === "string"
        ? prop.content
        : typeof obj.content === "string"
          ? obj.content
          : typeof obj.text === "string"
            ? obj.text
            : Array.isArray(prop.elements)
              ? renderCardSequence(prop.elements)
              : Array.isArray(obj.elements)
                ? renderCardSequence(obj.elements)
                : "";
    const label = rawLabel.trim();
    const url = resolveCardLinkUrl(prop.url ?? obj.url ?? prop.href ?? obj.href);
    if (label && url) {
      return label === url ? url : `[${label}](${url})`;
    }
    return label || url || "";
  }

  if (tag === "at") {
    const who =
      typeof prop.content === "string"
        ? prop.content.trim()
        : typeof prop.user_name === "string"
          ? prop.user_name.trim()
          : typeof obj.user_name === "string"
            ? obj.user_name.trim()
            : typeof prop.user_id === "string"
              ? prop.user_id.trim()
              : typeof obj.user_id === "string"
                ? obj.user_id.trim()
                : "";
    if (!who) return "";
    return who.startsWith("@") ? who : `@${who}`;
  }

  if (tag === "img" || tag === "image") {
    const alt =
      typeof asRecord(prop.alt).content === "string"
        ? String(asRecord(prop.alt).content).trim()
        : typeof asRecord(obj.alt).content === "string"
          ? String(asRecord(obj.alt).content).trim()
          : "";
    return alt;
  }

  return "";
}

function escapeMarkdownTableCell(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\|/g, "\\|");
}

function renderCardTable(obj: Record<string, unknown>, prop: Record<string, unknown>): string {
  const rawCols = Array.isArray(prop.columns)
    ? prop.columns
    : Array.isArray(obj.columns)
      ? obj.columns
      : [];
  const rawRows = Array.isArray(prop.rows)
    ? prop.rows
    : Array.isArray(obj.rows)
      ? obj.rows
      : [];
  if (rawCols.length === 0 && rawRows.length === 0) return "";

  const cols: Array<{ key: string; label: string }> = [];
  if (rawCols.length > 0) {
    for (let i = 0; i < rawCols.length; i++) {
      const col = asRecord(rawCols[i]);
      const key =
        typeof col.name === "string" && col.name.length > 0
          ? col.name
          : typeof col.key === "string" && col.key.length > 0
            ? col.key
            : String(i);
      const label =
        typeof col.displayName === "string"
          ? col.displayName.trim()
          : typeof col.display_name === "string"
            ? col.display_name.trim()
            : typeof col.title === "string"
              ? col.title.trim()
              : key;
      cols.push({ key, label });
    }
  } else {
    const firstRow = asRecord(rawRows[0]);
    for (const key of Object.keys(firstRow)) {
      cols.push({ key, label: key });
    }
  }
  if (cols.length === 0) return "";

  const lines: string[] = [];
  lines.push(`| ${cols.map((c) => escapeMarkdownTableCell(c.label)).join(" | ")} |`);
  lines.push(`| ${cols.map(() => "---").join(" | ")} |`);
  for (const rawRow of rawRows) {
    const row = asRecord(rawRow);
    const cells = cols.map((col) => {
      const cell = row[col.key];
      if (cell === null || cell === undefined) return "";
      if (typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean") {
        return escapeMarkdownTableCell(String(cell));
      }
      const cellObj = asRecord(cell);
      const target = "data" in cellObj ? cellObj.data : cell;
      return escapeMarkdownTableCell(renderCardNode(target));
    });
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

function renderCardList(obj: Record<string, unknown>, prop: Record<string, unknown>): string {
  const rawItems = Array.isArray(prop.items)
    ? prop.items
    : Array.isArray(obj.items)
      ? obj.items
      : [];
  if (rawItems.length === 0) return "";
  const lines: string[] = [];
  for (let i = 0; i < rawItems.length; i++) {
    const item = asRecord(rawItems[i]);
    const itemProp = asRecord(item.property);
    const level =
      typeof item.level === "number" && Number.isFinite(item.level) && item.level > 0
        ? Math.min(Math.trunc(item.level), 6)
        : 0;
    const indent = "  ".repeat(level);
    const itemType = String(item.type ?? itemProp.type ?? "ul").toLowerCase();
    const order =
      typeof item.order === "number" && Number.isFinite(item.order) ? item.order : i + 1;
    const marker = itemType === "ol" ? `${order}. ` : "- ";
    const body = Array.isArray(item.elements)
      ? renderCardSequence(item.elements)
      : Array.isArray(itemProp.elements)
        ? renderCardSequence(itemProp.elements)
        : renderCardNode(item.content ?? itemProp.content ?? item);
    const trimmed = body.trim();
    if (!trimmed) continue;
    lines.push(`${indent}${marker}${trimmed.replace(/\n/g, `\n${indent}  `)}`);
  }
  return lines.join("\n");
}

function renderCardSequence(nodes: readonly unknown[]): string {
  const blocks: string[] = [];
  let inlineBuf = "";

  const flushInline = () => {
    const normalized = inlineBuf
      .replace(/\r\n?/g, "\n")
      .replace(/^\n+|\n+$/g, "")
      .trim();
    inlineBuf = "";
    if (normalized) blocks.push(normalized);
  };

  for (const node of nodes) {
    if (node === null || node === undefined) continue;
    if (typeof node === "string") {
      inlineBuf += node;
      continue;
    }
    if (Array.isArray(node)) {
      flushInline();
      const nested = renderCardSequence(node).trim();
      if (nested) blocks.push(nested);
      continue;
    }
    if (typeof node !== "object") continue;
    const obj = node as Record<string, unknown>;
    const tag = typeof obj.tag === "string" ? obj.tag.toLowerCase() : "";
    if (INLINE_CARD_TAGS.has(tag)) {
      inlineBuf += renderInlineCardNode(obj);
      continue;
    }
    flushInline();
    const block = renderCardNode(obj).trim();
    if (block) blocks.push(block);
  }
  flushInline();
  return blocks.join("\n\n");
}

function renderCardNode(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node.trim();
  if (typeof node === "number" || typeof node === "boolean") return String(node);
  if (Array.isArray(node)) return renderCardSequence(node);
  if (typeof node !== "object") return "";

  const obj = node as Record<string, unknown>;
  const tag = typeof obj.tag === "string" ? obj.tag.toLowerCase() : "";
  const prop = asRecord(obj.property);

  if (INLINE_CARD_TAGS.has(tag)) {
    return renderInlineCardNode(obj).trim();
  }

  if (tag === "heading") {
    const rawLevel = Number(prop.level ?? obj.level);
    const level = Number.isFinite(rawLevel) ? Math.min(Math.max(Math.trunc(rawLevel), 1), 6) : 2;
    const text = Array.isArray(prop.elements)
      ? renderCardSequence(prop.elements)
      : Array.isArray(obj.elements)
        ? renderCardSequence(obj.elements)
        : typeof prop.content === "string"
          ? prop.content
          : typeof obj.content === "string"
            ? obj.content
            : "";
    const trimmed = text.trim();
    return trimmed ? `${"#".repeat(level)} ${trimmed}` : "";
  }

  if (tag === "list") {
    return renderCardList(obj, prop);
  }

  if (tag === "table") {
    return renderCardTable(obj, prop);
  }

  if (tag === "code_block") {
    const lang =
      typeof prop.language === "string"
        ? prop.language.trim()
        : typeof obj.language === "string"
          ? obj.language.trim()
          : "";
    const code =
      typeof prop.content === "string"
        ? prop.content
        : typeof obj.content === "string"
          ? obj.content
          : Array.isArray(prop.elements)
            ? renderCardSequence(prop.elements)
            : Array.isArray(obj.elements)
              ? renderCardSequence(obj.elements)
              : "";
    const trimmed = code.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    return trimmed ? `\`\`\`${lang}\n${trimmed}\n\`\`\`` : "";
  }

  if (tag === "blockquote" || tag === "quote") {
    const inner = Array.isArray(prop.elements)
      ? renderCardSequence(prop.elements)
      : Array.isArray(obj.elements)
        ? renderCardSequence(obj.elements)
        : typeof prop.content === "string"
          ? prop.content
          : typeof obj.content === "string"
            ? obj.content
            : "";
    const trimmed = inner.trim();
    if (!trimmed) return "";
    return trimmed
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
  }

  if (tag === "hr" || tag === "divider") {
    return "---";
  }

  if (tag === "markdown" || tag === "lark_md" || tag === "text") {
    if (Array.isArray(prop.elements) && prop.elements.length > 0) {
      return renderCardSequence(prop.elements);
    }
    if (Array.isArray(obj.elements) && obj.elements.length > 0) {
      return renderCardSequence(obj.elements);
    }
    const content =
      typeof prop.content === "string"
        ? prop.content
        : typeof obj.content === "string"
          ? obj.content
          : typeof obj.text === "string"
            ? obj.text
            : "";
    if (content.trim()) return content.trim();
    if (obj.text && typeof obj.text === "object") {
      return renderCardNode(obj.text);
    }
    return "";
  }

  if (tag === "column_set") {
    const cols = Array.isArray(prop.columns)
      ? prop.columns
      : Array.isArray(obj.columns)
        ? obj.columns
        : [];
    return cols
      .map((col) => renderCardNode(col).trim())
      .filter(Boolean)
      .join("\n\n");
  }

  if (tag === "collapsible_panel") {
    const parts: string[] = [];
    const panelHeader = asRecord(prop.header ?? obj.header);
    const titleText = renderCardNode(panelHeader.title).trim();
    if (titleText) parts.push(titleText);
    const bodyText = Array.isArray(prop.elements)
      ? renderCardSequence(prop.elements)
      : Array.isArray(obj.elements)
        ? renderCardSequence(obj.elements)
        : "";
    if (bodyText.trim()) parts.push(bodyText.trim());
    return parts.join("\n\n");
  }

  const parts: string[] = [];
  if (typeof prop.content === "string" && prop.content.trim()) {
    parts.push(prop.content.trim());
  } else if (typeof obj.content === "string" && obj.content.trim()) {
    parts.push(obj.content.trim());
  }
  if (obj.text !== undefined) {
    const t = renderCardNode(obj.text).trim();
    if (t) parts.push(t);
  }
  if (prop.text !== undefined) {
    const t = renderCardNode(prop.text).trim();
    if (t) parts.push(t);
  }
  const fields = Array.isArray(prop.fields)
    ? prop.fields
    : Array.isArray(obj.fields)
      ? obj.fields
      : [];
  for (const field of fields) {
    const fObj = asRecord(field);
    const ft = renderCardNode(fObj.text ?? fObj).trim();
    if (ft) parts.push(ft);
  }
  if (Array.isArray(prop.elements) && prop.elements.length > 0) {
    const elText = renderCardSequence(prop.elements).trim();
    if (elText) parts.push(elText);
  }
  if (Array.isArray(obj.elements) && obj.elements.length > 0) {
    const elText = renderCardSequence(obj.elements).trim();
    if (elText) parts.push(elText);
  }
  if (Array.isArray(prop.items) && prop.items.length > 0) {
    const itemText = renderCardList(obj, prop).trim();
    if (itemText) parts.push(itemText);
  }
  if (obj.body && typeof obj.body === "object") {
    const bodyText = renderCardNode(obj.body).trim();
    if (bodyText) parts.push(bodyText);
  }
  return parts.join("\n\n");
}

/**
 * 解析飞书消息正文（兼容 interactive 卡片 raw_card_content schema 2.0/1.0、text 与 post）。
 */
export function extractFeishuMessageContent(
  rawBodyContent: unknown,
  msgType: string,
): { text: string; streaming: boolean } {
  const raw = typeof rawBodyContent === "string" ? rawBodyContent.trim() : "";
  if (!raw) return { text: "", streaming: false };

  let parsed: Record<string, unknown> | null = null;
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      parsed = obj as Record<string, unknown>;
    }
  } catch {
    return { text: raw, streaming: false };
  }
  if (!parsed) return { text: raw, streaming: false };

  if (msgType === "text" && typeof parsed.text === "string") {
    return { text: parsed.text.trim(), streaming: false };
  }

  if (msgType === "interactive" || typeof parsed.json_card === "string") {
    let cardObj: Record<string, unknown> = parsed;
    if (typeof parsed.json_card === "string") {
      try {
        const inner = JSON.parse(parsed.json_card);
        if (inner && typeof inner === "object" && !Array.isArray(inner)) {
          cardObj = inner as Record<string, unknown>;
        }
      } catch {
        /* 回退解析外层 */
      }
    }
    const config = asRecord(cardObj.config);
    const streaming = config.streamingMode === true || config.streaming_mode === true;
    const parts: string[] = [];
    const headerTitle = asRecord(asRecord(cardObj.header).title);
    if (typeof headerTitle.content === "string" && headerTitle.content.trim()) {
      parts.push(headerTitle.content.trim());
    }
    const bodyText = renderCardNode(cardObj.body ?? cardObj.elements ?? cardObj).trim();
    if (bodyText) parts.push(bodyText);
    const joined = parts
      .join("\n\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (joined) return { text: joined, streaming };
    if (typeof parsed.title === "string" && parsed.title.trim()) {
      return { text: parsed.title.trim(), streaming };
    }
    return { text: "", streaming };
  }

  if (msgType === "post") {
    const parts: string[] = [];
    const walkPost = (node: unknown) => {
      if (Array.isArray(node)) {
        for (const item of node) walkPost(item);
        return;
      }
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if (typeof obj.text === "string" && obj.text.trim()) parts.push(obj.text.trim());
      if (obj.content) walkPost(obj.content);
      if (obj.zh_cn) walkPost(obj.zh_cn);
      if (obj.en_us) walkPost(obj.en_us);
    };
    walkPost(parsed);
    return { text: parts.join("\n").trim(), streaming: false };
  }

  if (typeof parsed.text === "string") {
    return { text: parsed.text.trim(), streaming: false };
  }
  return { text: "", streaming: false };
}

function normalizeIdempotencyKey(requestId: string): string {
  const cleaned = requestId.trim();
  if (/^[A-Za-z0-9_-]{1,48}$/.test(cleaned)) return cleaned;
  return `wb-${createHash("sha256").update(cleaned).digest("hex").slice(0, 32)}`;
}

function parseCreateTimeMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  }
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createFeishuWorkBuddyChannel(
  options: FeishuChannelOptions = {},
): WorkBuddyChannelTransport {
  const homeDir = options.homeDir ?? homedir();
  const settingsFile =
    options.workbuddySettingsFile ?? join(homeDir, ".workbuddy", "settings.json");
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const existsFile = options.existsFile ?? existsSync;
  const runCli = options.runCli ?? defaultRunCli;
  const now = options.now ?? Date.now;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probePollIntervalMs = options.probePollIntervalMs ?? DEFAULT_PROBE_POLL_MS;

  let cachedDiscovery: WorkBuddyChannelDiscovery | null = null;

  async function resolveChatIdFromMessageId(
    cmd: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    for (const identity of ["bot", "user"] as const) {
      const res = await runCli(
        cmd,
        ["api", "GET", `/open-apis/im/v1/messages/${messageId}`, "--as", identity],
        { signal },
      );
      if (res.code !== 0) continue;
      const json = parseJsonFromOutput(res.stdout);
      const items = asRecord(json?.data).items;
      if (Array.isArray(items) && items.length > 0) {
        const chatId = asRecord(items[0]).chat_id;
        if (typeof chatId === "string" && chatId.trim()) return chatId.trim();
      }
    }
    return null;
  }

  async function discover(
    opts?: { fresh?: boolean },
  ): Promise<WorkBuddyChannelDiscovery> {
    if (!opts?.fresh && cachedDiscovery) return cachedDiscovery;
    const checkedAt = now();
    const wb = inspectWorkBuddyFeishuChannel(settingsFile);
    const larkCmd = resolveLarkCliCommand({ env, homeDir, platform, existsFile });

    const base: WorkBuddyChannelDiscovery = {
      channel: "feishu",
      channel_label: "飞书",
      ready: false,
      state: "channel_not_configured",
      message: "",
      workbuddy_channel: {
        found: wb.found,
        enabled: wb.enabled,
        connection_mode: wb.connection_mode,
        app_id: wb.app_id,
      },
      cli_tool: {
        name: "lark-cli",
        installed: Boolean(larkCmd),
        command: larkCmd,
        logged_in: false,
        token_status: null,
        app_id: null,
        user_name: null,
        login_command: "lark-cli auth login",
      },
      target: {
        bot_name: null,
        bot_open_id: null,
        chat_id: null,
      },
      checked_at: checkedAt,
    };

    if (!wb.found || !wb.enabled) {
      base.state = "channel_not_configured";
      base.message = !wb.settings_exists
        ? "未检测到 WorkBuddy 配置文件（~/.workbuddy/settings.json），请先在 WorkBuddy 桌面端开启助理并接通飞书远程通道"
        : "WorkBuddy 尚未启用飞书远程通道，请先在 WorkBuddy 桌面端「助理 → 远程通道」完成飞书集成";
      cachedDiscovery = base;
      return base;
    }

    if (!larkCmd) {
      base.state = "cli_missing";
      base.message =
        "已检测到 WorkBuddy 飞书通道，但本机未找到 lark-cli；请先安装并登录 lark-cli（运行 lark-cli auth login）";
      cachedDiscovery = base;
      return base;
    }

    const authRes = await runCli(larkCmd, ["auth", "status"]);
    const authJson = parseJsonFromOutput(authRes.stdout);
    if (authRes.code !== 0 || !authJson || authJson.ok === false) {
      const errMsg =
        typeof asRecord(authJson?.error).message === "string"
          ? String(asRecord(authJson?.error).message)
          : authRes.stderr.trim();
      base.state = "cli_not_logged_in";
      base.message = errMsg
        ? `lark-cli 尚未就绪（${errMsg.slice(0, 160)}）；请在终端运行 lark-cli auth login 后重新检测`
        : "lark-cli 尚未登录用户态，请在终端运行 lark-cli auth login 后重新检测";
      cachedDiscovery = base;
      return base;
    }

    const tokenStatus =
      typeof authJson.tokenStatus === "string" ? authJson.tokenStatus : null;
    const identity = typeof authJson.identity === "string" ? authJson.identity : null;
    const cliAppId = safeFeishuAppId(authJson.appId);
    const userName =
      typeof authJson.userName === "string" && authJson.userName.trim()
        ? authJson.userName.trim()
        : null;
    const refreshExpiresAt =
      typeof authJson.refreshExpiresAt === "string"
        ? Date.parse(authJson.refreshExpiresAt)
        : NaN;
    const refreshValid =
      Number.isFinite(refreshExpiresAt) && refreshExpiresAt > checkedAt;
    const loggedIn =
      identity === "user" &&
      (tokenStatus === "valid" || (tokenStatus === "needs_refresh" && refreshValid));

    base.cli_tool = {
      ...base.cli_tool,
      logged_in: loggedIn,
      token_status: tokenStatus,
      app_id: cliAppId,
      user_name: userName,
    };

    if (!loggedIn) {
      base.state = "cli_not_logged_in";
      base.message =
        "lark-cli 用户登录已过期或未登录，请在终端运行 lark-cli auth login 后点击「重新检测」";
      cachedDiscovery = base;
      return base;
    }

    if (wb.app_id && cliAppId && wb.app_id !== cliAppId) {
      base.state = "app_mismatch";
      base.message = `lark-cli 当前应用（${cliAppId}）与 WorkBuddy 飞书通道应用（${wb.app_id}）不一致，请先切换 lark-cli 到同一飞书应用`;
      cachedDiscovery = base;
      return base;
    }

    // 查机器人信息（bot open_id 与名称）
    const botRes = await runCli(larkCmd, [
      "api",
      "GET",
      "/open-apis/bot/v3/info",
      "--as",
      "bot",
    ]);
    const botJson = parseJsonFromOutput(botRes.stdout);
    const bot = asRecord(botJson?.bot);
    const botOpenId =
      typeof bot.open_id === "string" && bot.open_id.trim()
        ? bot.open_id.trim()
        : null;
    const botName =
      typeof bot.app_name === "string" && bot.app_name.trim()
        ? bot.app_name.trim()
        : null;
    base.target.bot_open_id = botOpenId;
    base.target.bot_name = botName;

    if (!botOpenId) {
      base.state = "chat_not_found";
      base.message =
        "已检测到飞书通道与 lark-cli 登录态，但未能读取助理机器人信息；请确认飞书应用已启用机器人能力";
      cachedDiscovery = base;
      return base;
    }

    // 自动定位当前用户与助理机器人的单聊 chat_id（严格单聊，绝不碰群聊）
    const dmRes = await runCli(larkCmd, [
      "im",
      "+chat-messages-list",
      "--user-id",
      botOpenId,
      "--as",
      "user",
      "--page-size",
      "1",
      "--format",
      "json",
    ]);
    const dmJson = parseJsonFromOutput(dmRes.stdout);
    const dmData = asRecord(dmJson?.data);
    let chatId: string | null =
      typeof dmData.chat_id === "string" && dmData.chat_id.trim()
        ? dmData.chat_id.trim()
        : null;
    if (!chatId && Array.isArray(dmData.messages) && dmData.messages.length > 0) {
      const firstMsg = asRecord(dmData.messages[0]);
      if (typeof firstMsg.chat_id === "string" && firstMsg.chat_id.trim()) {
        chatId = firstMsg.chat_id.trim();
      } else if (typeof firstMsg.message_id === "string" && firstMsg.message_id.trim()) {
        chatId = await resolveChatIdFromMessageId(larkCmd, firstMsg.message_id.trim());
      }
    }
    base.target.chat_id = chatId;

    if (!chatId) {
      base.state = "chat_not_found";
      base.message = `已识别飞书助理机器人「${botName ?? botOpenId}」，尚未找到历史单聊会话；请先在飞书给该机器人发送任意一条私聊消息，然后点击「重新检测」`;
      cachedDiscovery = base;
      return base;
    }

    base.ready = true;
    base.state = "ready";
    base.message = `已自动接通飞书远程通道（助理：${botName ?? "WorkBuddy"} · 单聊就绪）`;
    cachedDiscovery = base;
    return base;
  }

  async function requireReadyTarget(): Promise<{
    cmd: string;
    chatId: string;
    appId: string | null;
    botOpenId: string | null;
  }> {
    const info = await discover({ fresh: false });
    const latest = info.ready ? info : await discover({ fresh: true });
    if (!latest.ready || !latest.cli_tool.command || !latest.target.chat_id) {
      throw new WorkBuddyApiError(
        latest.state === "channel_not_configured"
          ? "not_configured"
          : latest.state === "cli_not_logged_in" || latest.state === "cli_missing"
            ? "unauthorized"
            : "offline",
        latest.message || "WorkBuddy 飞书远程通道未就绪，请先在配置页重新检测",
      );
    }
    return {
      cmd: latest.cli_tool.command,
      chatId: latest.target.chat_id,
      appId: latest.workbuddy_channel.app_id ?? latest.cli_tool.app_id,
      botOpenId: latest.target.bot_open_id,
    };
  }

  async function sendMessage(
    input: { content: string; requestId: string },
    opts?: { signal?: AbortSignal },
  ): Promise<WorkBuddyChannelSendResult> {
    const { cmd, chatId } = await requireReadyTarget();
    const idempotencyKey = normalizeIdempotencyKey(input.requestId);
    const createdAtMs = now();
    const res = await runCli(
      cmd,
      [
        "im",
        "+messages-send",
        "--chat-id",
        chatId,
        "--text",
        input.content,
        "--as",
        "user",
        "--idempotency-key",
        idempotencyKey,
      ],
      { signal: opts?.signal, timeoutMs: 30_000 },
    );

    if (res.timedOut) {
      throw new WorkBuddyApiError(
        "timeout",
        "通过 lark-cli 发送飞书单聊消息超时，结果未知",
      );
    }
    const json = parseJsonFromOutput(res.stdout);
    if (res.code !== 0 || json?.ok === false) {
      const errText =
        typeof asRecord(json?.error).message === "string"
          ? String(asRecord(json?.error).message)
          : res.stderr.trim() || "lark-cli 发送失败";
      if (/auth|token|login|expired|401/i.test(errText)) {
        throw new WorkBuddyApiError(
          "expired",
          `lark-cli 登录态失效（${errText.slice(0, 160)}），请重新运行 lark-cli auth login`,
        );
      }
      throw new WorkBuddyApiError(
        "server_error",
        `飞书单聊发送失败：${errText.slice(0, 200)}`,
      );
    }
    const data = asRecord(json?.data ?? json);
    const messageId =
      typeof data.message_id === "string" && data.message_id.trim()
        ? data.message_id.trim()
        : typeof json?.message_id === "string" && json.message_id.trim()
          ? json.message_id.trim()
          : "";
    if (!messageId) {
      throw new WorkBuddyApiError(
        "invalid_response",
        "lark-cli 发送响应缺少 message_id，结果未知",
      );
    }
    return {
      message_id: messageId,
      chat_id: chatId,
      created_at_ms: createdAtMs,
    };
  }

  async function listMessages(
    query: {
      afterMessageId?: string | null;
      afterTimestampMs?: number | null;
      limit?: number;
      chatId?: string | null;
    } = {},
    opts?: { signal?: AbortSignal },
  ): Promise<WorkBuddyMessage[]> {
    const target = await requireReadyTarget();
    const chatId = query.chatId ?? target.chatId;
    const pageSize = Math.min(Math.max(Math.trunc(query.limit ?? 20), 1), 50);
    const params = JSON.stringify({
      container_id_type: "chat",
      container_id: chatId,
      sort_type: "ByCreateTimeDesc",
      page_size: pageSize,
      card_msg_content_type: "raw_card_content",
    });

    let res: CliRunResult | null = null;
    let parsed: Record<string, unknown> | null = null;
    for (const identity of ["bot", "user"] as const) {
      res = await runCli(
        target.cmd,
        ["api", "GET", "/open-apis/im/v1/messages", "--params", params, "--as", identity],
        { signal: opts?.signal, timeoutMs: 20_000 },
      );
      if (res.timedOut) {
        throw new WorkBuddyApiError("timeout", "轮询飞书单聊消息超时");
      }
      parsed = parseJsonFromOutput(res.stdout);
      if (res.code === 0 && parsed && parsed.code === 0) break;
    }

    if (!res || res.code !== 0 || !parsed || parsed.code !== 0) {
      const detail =
        typeof parsed?.msg === "string"
          ? parsed.msg
          : res?.stderr?.trim() || "无法读取飞书单聊历史";
      throw new WorkBuddyApiError(
        "server_error",
        `读取飞书单聊消息失败：${detail.slice(0, 200)}`,
      );
    }

    const rawItems = asRecord(parsed.data).items;
    if (!Array.isArray(rawItems)) return [];

    // 飞书按 ByCreateTimeDesc 返回（新→旧），翻转为时间正序（旧→新）便于游标截取。
    const chronological = [...rawItems].reverse();
    let startIndex = 0;
    if (query.afterMessageId) {
      const idx = chronological.findIndex(
        (item) => asRecord(item).message_id === query.afterMessageId,
      );
      if (idx >= 0) {
        startIndex = idx + 1;
      } else if (query.afterTimestampMs != null) {
        startIndex = chronological.findIndex((item) => {
          const ts = parseCreateTimeMs(asRecord(item).create_time);
          return ts !== null && ts >= query.afterTimestampMs!;
        });
        if (startIndex < 0) return [];
      }
    } else if (query.afterTimestampMs != null) {
      startIndex = chronological.findIndex((item) => {
        const ts = parseCreateTimeMs(asRecord(item).create_time);
        return ts !== null && ts >= query.afterTimestampMs!;
      });
      if (startIndex < 0) return [];
    }

    const messages: WorkBuddyMessage[] = [];
    for (const rawItem of chronological.slice(startIndex)) {
      const item = asRecord(rawItem);
      const messageId =
        typeof item.message_id === "string" ? item.message_id.trim() : "";
      if (!messageId) continue;
      if (item.deleted === true) continue;
      const sender = asRecord(item.sender);
      const senderType = String(sender.sender_type ?? "").toLowerCase();
      const senderId = typeof sender.id === "string" ? sender.id.trim() : "";
      const isApp = senderType === "app";
      // 仅接收匹配当前 WorkBuddy 飞书应用的机器人回复（避免其他 app 干扰）。
      if (isApp && target.appId && senderId && senderId !== target.appId) {
        continue;
      }
      const msgType =
        typeof item.msg_type === "string" && item.msg_type.trim()
          ? item.msg_type.trim()
          : "text";
      const createdAtMs = parseCreateTimeMs(item.create_time);
      const { text, streaming } = extractFeishuMessageContent(
        asRecord(item.body).content,
        msgType,
      );
      messages.push({
        message_id: messageId,
        role: isApp ? "assistant" : "user",
        content: text ? [{ type: "text", text }] : [],
        text,
        thinking: null,
        msg_type: msgType,
        created_at: createdAtMs ? new Date(createdAtMs).toISOString() : null,
        created_at_ms: createdAtMs,
        attachments: [],
        metadata: {
          channel: "feishu",
          chat_id: typeof item.chat_id === "string" ? item.chat_id : chatId,
          sender_type: senderType,
          sender_id: senderId,
          streaming,
        },
        is_permission_request: false,
        is_completed: isApp ? !streaming && text.length > 0 : true,
      });
    }
    return messages;
  }

  async function testConnection(opts?: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    signal?: AbortSignal;
  }): Promise<WorkBuddyConnectionTestResult> {
    const startedAt = now();
    const timeoutMs = opts?.timeoutMs ?? probeTimeoutMs;
    const pollMs = opts?.pollIntervalMs ?? probePollIntervalMs;

    const info = await discover({ fresh: true });
    if (!info.ready) {
      return {
        ok: false,
        mode: "remote-channel",
        channel: "feishu",
        duration_ms: Math.max(0, now() - startedAt),
        message: info.message,
        checked_at: now(),
      };
    }

    const token = `WB_OK_${String(startedAt).slice(-6)}`;
    const probeText = `DSH 海螺只读连通测试：请仅回复 ${token}，不要调用任何工具、不要读写文件或执行命令。`;
    const requestId = `wb-probe-${startedAt}`;

    let sent: WorkBuddyChannelSendResult;
    try {
      sent = await sendMessage(
        { content: probeText, requestId },
        { signal: opts?.signal },
      );
    } catch (error) {
      return {
        ok: false,
        mode: "remote-channel",
        channel: "feishu",
        duration_ms: Math.max(0, now() - startedAt),
        message:
          error instanceof Error ? error.message : "发送飞书单聊连通测试消息失败",
        checked_at: now(),
      };
    }

    const deadline = startedAt + timeoutMs;
    while (now() < deadline) {
      const remaining = deadline - now();
      if (remaining <= 0) break;
      try {
        await sleep(Math.min(pollMs, remaining), opts?.signal);
      } catch {
        return {
          ok: false,
          mode: "remote-channel",
          channel: "feishu",
          duration_ms: Math.max(0, now() - startedAt),
          message: "连通测试已取消",
          checked_at: now(),
        };
      }

      try {
        const tail = await listMessages(
          {
            afterMessageId: sent.message_id,
            afterTimestampMs: sent.created_at_ms - 5_000,
            chatId: sent.chat_id,
            limit: 10,
          },
          { signal: opts?.signal },
        );
        const reply = [...tail]
          .reverse()
          .find((m) => m.role === "assistant" && m.is_completed && m.text.trim());
        if (reply) {
          const durationMs = Math.max(0, now() - startedAt);
          const secs = (durationMs / 1000).toFixed(1);
          const preview = reply.text.trim().slice(0, 120);
          return {
            ok: true,
            mode: "remote-channel",
            channel: "feishu",
            duration_ms: durationMs,
            reply_preview: preview,
            message: `飞书远程通道连通正常（耗时 ${secs} 秒）`,
            checked_at: now(),
          };
        }
      } catch {
        /* 轮询单次抖动继续在超时窗口内重试 */
      }
    }

    return {
      ok: false,
      mode: "remote-channel",
      channel: "feishu",
      duration_ms: Math.max(0, now() - startedAt),
      message:
        "已发送单聊探针消息，但在超时内未收到 WorkBuddy 助理回复；请确认 WorkBuddy 桌面端运行中、账号已登录且飞书远程通道在线",
      checked_at: now(),
    };
  }

  return {
    kind: "feishu",
    label: "飞书",
    discover,
    sendMessage,
    listMessages,
    testConnection,
  };
}
