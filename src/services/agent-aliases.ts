import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch as watchFs,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { basename, dirname } from "node:path";
import { randomUUID } from "node:crypto";

export const KNOWN_ALIAS_AGENTS = ["dsh", "agy", "claude", "codex", "hermes", "grok", "doubao"] as const;
export type KnownAliasAgent = (typeof KNOWN_ALIAS_AGENTS)[number];

export interface AgentAliasEntry {
  display_name: string;
  aliases: string[];
}

export interface AgentAliasConfig {
  format: 1;
  agents: Record<KnownAliasAgent, AgentAliasEntry>;
}

export interface AgentAliasConflict {
  alias: string;
  agents: KnownAliasAgent[];
}

export interface AgentAliasSnapshot extends AgentAliasConfig {
  file: string;
  summary: string;
  conflicts: AgentAliasConflict[];
}

export interface AgentAliasStore {
  readonly file: string;
  ensure(): { created: boolean; updated?: boolean; file: string };
  read(): AgentAliasSnapshot;
  save(raw: unknown): AgentAliasSnapshot;
  resolve(input: unknown): KnownAliasAgent | null;
  summary(): string;
  watch(
    onChange: (snapshot: AgentAliasSnapshot) => void,
    options?: { debounceMs?: number; onError?: (error: unknown) => void },
  ): () => void;
}

const CANONICAL_LABELS: Record<KnownAliasAgent, string> = {
  dsh: "DSH",
  agy: "Antigravity",
  claude: "Claude",
  codex: "Codex",
  hermes: "Hermes",
  grok: "Grok",
  doubao: "豆包",
};

const BUILTIN_SYNONYMS: Record<string, KnownAliasAgent> = {
  dsh: "dsh",
  agy: "agy",
  antigravity: "agy",
  claude: "claude",
  codex: "codex",
  hermes: "hermes",
  grok: "grok",
  doubao: "doubao",
  豆包: "doubao",
};

// 旧版首次落盘时的出厂默认展示名（未配置任何 aliases），用于升级时安全补齐新默认别名，绝不覆盖用户修改。
const LEGACY_FACTORY_DISPLAY_NAMES: Record<KnownAliasAgent, string> = {
  dsh: "大肥鱼",
  agy: "哈基米",
  claude: "Claude",
  codex: "Codex",
  hermes: "Hermes",
  grok: "Grok",
  doubao: "豆包",
};

const MAX_ALIASES_PER_AGENT = 20;

export function defaultAgentAliasConfig(): AgentAliasConfig {
  return {
    format: 1,
    agents: {
      dsh: {
        display_name: "大肥鱼",
        aliases: [
          "蓝鲸",
          "鲸鱼",
          "小鲸鱼",
          "鲸鱼娘",
          "肥鱼",
          "胖鱼",
          "D老师",
          "DeepSeek",
          "深度求索",
          "DS",
        ],
      },
      agy: {
        display_name: "哈基米",
        aliases: [
          "反重力",
          "谷歌反重力",
          "Google Antigravity",
          "Gemini",
          "双子座",
          "双子",
          "芥末泥",
          "小gem",
          "AGY",
        ],
      },
      claude: {
        display_name: "Claude",
        aliases: [
          "CC",
          "Claude Code",
          "克劳德",
          "克总",
          "小克",
          "克宝",
          "老克",
          "C酱",
          "C总",
          "Anthropic",
        ],
      },
      codex: {
        display_name: "Codex",
        aliases: [
          "CDX",
          "Codex CLI",
          "OpenAI Codex",
          "OpenAI",
          "OAI",
          "大O",
          "GPT",
          "ChatGPT",
          "鸡皮踢",
          "考迪克斯",
        ],
      },
      hermes: {
        display_name: "爱马仕",
        aliases: ["赫尔墨斯", "Hermes Agent", "小马", "马哥", "神使", "Nous"],
      },
      grok: {
        display_name: "Grok",
        aliases: ["Grok CLI", "Grok Build", "xAI", "格罗克", "老马", "马斯克"],
      },
      doubao: {
        display_name: "豆包",
        aliases: ["小豆包", "豆宝", "豆子", "豆姐", "豆糕", "包子", "字节豆包"],
      },
    },
  };
}

function cleanAlias(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.length > 32) return null;
  return cleaned;
}

function isUnsafeMarkdownAlias(value: string): boolean {
  return value.startsWith("@") || value.includes("`");
}

function normalizeKey(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

export function findAgentAliasConflicts(config: AgentAliasConfig): AgentAliasConflict[] {
  const owners = new Map<string, { display: string; agents: Set<KnownAliasAgent> }>();
  const addOwner = (rawName: string, agent: KnownAliasAgent) => {
    const cleaned = cleanAlias(rawName);
    if (!cleaned) return;
    const key = normalizeKey(cleaned);
    let bucket = owners.get(key);
    if (!bucket) {
      bucket = { display: cleaned, agents: new Set() };
      owners.set(key, bucket);
    }
    bucket.agents.add(agent);
  };
  for (const id of KNOWN_ALIAS_AGENTS) {
    const entry = config.agents[id];
    for (const rawName of [entry.display_name, ...entry.aliases]) {
      const cleaned = cleanAlias(rawName);
      if (!cleaned) continue;
      const key = normalizeKey(cleaned);
      if (Object.hasOwn(BUILTIN_SYNONYMS, key)) {
        const builtinOwner = BUILTIN_SYNONYMS[key]!;
        if (builtinOwner !== id) {
          addOwner(cleaned, builtinOwner);
        }
      }
      addOwner(cleaned, id);
    }
  }
  const order = new Map<KnownAliasAgent, number>(
    KNOWN_ALIAS_AGENTS.map((id, index) => [id, index]),
  );
  const conflicts: AgentAliasConflict[] = [];
  for (const { display, agents } of owners.values()) {
    if (agents.size > 1) {
      conflicts.push({
        alias: display,
        agents: [...agents].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)),
      });
    }
  }
  return conflicts;
}

export function formatAgentAliasConflicts(conflicts: AgentAliasConflict[]): string {
  return conflicts
    .map(
      ({ alias, agents }) =>
        `${alias}（${agents.map((id) => CANONICAL_LABELS[id]).join(" / ")}）`,
    )
    .join("；");
}

function assertValidSaveInput(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("别名配置必须是对象");
  }
  const root = raw as Record<string, unknown>;
  const source =
    root.agents && typeof root.agents === "object" && !Array.isArray(root.agents)
      ? (root.agents as Record<string, unknown>)
      : root;
  for (const id of KNOWN_ALIAS_AGENTS) {
    const entry = source[id];
    if (entry === undefined) continue;
    if (typeof entry === "string") {
      const cleaned = cleanAlias(entry);
      if (!cleaned || isUnsafeMarkdownAlias(cleaned)) {
        throw new TypeError(`${CANONICAL_LABELS[id]} 的昵称格式无效（不能为空、不能超过 32 字、不能以 @ 开头或含反引号）`);
      }
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError(`${CANONICAL_LABELS[id]} 的别名配置项必须是对象`);
    }
    const obj = entry as Record<string, unknown>;
    const displayRaw = obj.display_name ?? obj.nickname;
    if (displayRaw !== undefined) {
      const cleaned = cleanAlias(displayRaw);
      if (!cleaned || isUnsafeMarkdownAlias(cleaned)) {
        throw new TypeError(`${CANONICAL_LABELS[id]} 的主昵称格式无效（不能为空、不能超过 32 字、不能以 @ 开头或含反引号）`);
      }
    }
    if (obj.aliases !== undefined) {
      if (!Array.isArray(obj.aliases)) {
        throw new TypeError(`${CANONICAL_LABELS[id]} 的 aliases 必须是字符串数组`);
      }
      for (const item of obj.aliases) {
        const cleaned = cleanAlias(item);
        if (!cleaned || isUnsafeMarkdownAlias(cleaned)) {
          throw new TypeError(`${CANONICAL_LABELS[id]} 存在无效别名（不能为空、不能超过 32 字、不能以 @ 开头或含反引号）`);
        }
      }
    }
  }
}

function parseConfig(raw: unknown): AgentAliasConfig {
  const defaults = defaultAgentAliasConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
  const root = raw as Record<string, unknown>;
  const source =
    root.agents && typeof root.agents === "object" && !Array.isArray(root.agents)
      ? (root.agents as Record<string, unknown>)
      : root;
  const agents = { ...defaults.agents };
  for (const id of KNOWN_ALIAS_AGENTS) {
    const entry = source[id];
    if (typeof entry === "string") {
      const display = cleanAlias(entry);
      if (display) agents[id] = { display_name: display, aliases: [] };
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const display = cleanAlias(obj.display_name ?? obj.nickname) ?? defaults.agents[id].display_name;
    const seen = new Set<string>([normalizeKey(display)]);
    const aliases: string[] = [];
    if (Array.isArray(obj.aliases)) {
      for (const item of obj.aliases) {
        const cleaned = cleanAlias(item);
        if (!cleaned) continue;
        const key = normalizeKey(cleaned);
        if (seen.has(key)) continue;
        seen.add(key);
        aliases.push(cleaned);
        if (aliases.length >= MAX_ALIASES_PER_AGENT) break;
      }
    }
    agents[id] = { display_name: display, aliases };
  }
  return { format: 1, agents };
}

function isUntouchedLegacyFactoryConfig(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const root = raw as Record<string, unknown>;
  if (root.format !== 1) return false;
  if (!root.agents || typeof root.agents !== "object" || Array.isArray(root.agents)) return false;
  const agents = root.agents as Record<string, unknown>;
  const keys = Object.keys(agents);
  if (keys.length === 0) return false;
  const known = new Set<string>(KNOWN_ALIAS_AGENTS);
  for (const key of keys) {
    if (!known.has(key)) return false;
    const entry = agents[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const obj = entry as Record<string, unknown>;
    if (obj.display_name !== LEGACY_FACTORY_DISPLAY_NAMES[key as KnownAliasAgent]) return false;
    if (obj.nickname !== undefined) return false;
    if (!Array.isArray(obj.aliases) || obj.aliases.length !== 0) return false;
  }
  return true;
}

export function formatAgentAliasSummary(config: AgentAliasConfig): string {
  const conflictKeys = new Set(
    findAgentAliasConflicts(config).map((item) => normalizeKey(item.alias)),
  );
  const parts: string[] = [];
  for (const id of KNOWN_ALIAS_AGENTS) {
    const entry = config.agents[id];
    const canonical = CANONICAL_LABELS[id];
    const customNames: string[] = [];
    const displayKey = normalizeKey(entry.display_name);
    if (
      !conflictKeys.has(displayKey) &&
      !isUnsafeMarkdownAlias(entry.display_name) &&
      displayKey !== normalizeKey(canonical) &&
      displayKey !== id
    ) {
      customNames.push(entry.display_name);
    }
    for (const alias of entry.aliases) {
      const key = normalizeKey(alias);
      if (
        !conflictKeys.has(key) &&
        !isUnsafeMarkdownAlias(alias) &&
        key !== normalizeKey(canonical) &&
        key !== id
      ) {
        customNames.push(alias);
      }
    }
    if (customNames.length > 0) {
      parts.push(`${customNames.join("/")} = ${canonical}（${id}）`);
    }
  }
  return parts.join("；");
}

export function resolveAgentAlias(input: unknown, config: AgentAliasConfig): KnownAliasAgent | null {
  const cleaned = cleanAlias(input);
  if (!cleaned) return null;
  const key = normalizeKey(cleaned);
  if (Object.hasOwn(BUILTIN_SYNONYMS, key)) return BUILTIN_SYNONYMS[key]!;
  let matched: KnownAliasAgent | null = null;
  for (const id of KNOWN_ALIAS_AGENTS) {
    const entry = config.agents[id];
    const candidates = [entry.display_name, ...entry.aliases].map(normalizeKey);
    if (candidates.includes(key)) {
      if (matched && matched !== id) return null;
      matched = id;
    }
  }
  return matched;
}

export function createAgentAliasStore(file: string): AgentAliasStore {
  function writeAtomically(config: AgentAliasConfig): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(config, null, 2) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  function ensure(): { created: boolean; updated?: boolean; file: string } {
    if (!existsSync(file)) {
      writeAtomically(defaultAgentAliasConfig());
      return { created: true, file };
    }
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (isUntouchedLegacyFactoryConfig(raw)) {
        writeAtomically(defaultAgentAliasConfig());
        return { created: false, updated: true, file };
      }
    } catch {
      // 保留用户或损坏的原文件，不强制覆盖。
    }
    return { created: false, file };
  }
  function load(): AgentAliasConfig {
    try {
      const raw = readFileSync(file, "utf8");
      return parseConfig(JSON.parse(raw));
    } catch {
      return defaultAgentAliasConfig();
    }
  }
  function read(): AgentAliasSnapshot {
    const config = load();
    return {
      ...config,
      file,
      summary: formatAgentAliasSummary(config),
      conflicts: findAgentAliasConflicts(config),
    };
  }
  function save(raw: unknown): AgentAliasSnapshot {
    assertValidSaveInput(raw);
    const parsed = parseConfig(raw);
    const conflicts = findAgentAliasConflicts(parsed);
    if (conflicts.length > 0) {
      throw new TypeError(
        `Agent 别名存在跨 Agent 撞名，已拒绝保存：${formatAgentAliasConflicts(conflicts)}`,
      );
    }
    writeAtomically(parsed);
    return {
      ...parsed,
      file,
      summary: formatAgentAliasSummary(parsed),
      conflicts: [],
    };
  }
  function watch(
    onChange: (snapshot: AgentAliasSnapshot) => void,
    {
      debounceMs = 150,
      onError,
    }: { debounceMs?: number; onError?: (error: unknown) => void } = {},
  ): () => void {
    const dir = dirname(file);
    const targetName = basename(file);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let dirWatcher: FSWatcher | null = null;
    let fileWatcher: FSWatcher | null = null;
    const closeFileWatcher = () => {
      if (!fileWatcher) return;
      try {
        fileWatcher.close();
      } catch {
        /* 忽略关闭异常 */
      }
      fileWatcher = null;
    };
    const attachFileWatcher = () => {
      closeFileWatcher();
      if (stopped || !existsSync(file)) return;
      try {
        fileWatcher = watchFs(file, { persistent: false }, (eventType) => {
          schedule();
          if (eventType === "rename") attachFileWatcher();
        });
        fileWatcher.on("error", () => {
          closeFileWatcher();
        });
        fileWatcher.unref?.();
      } catch {
        /* 文件可能在并发替换瞬间不可用，由目录监听兜底重挂 */
      }
    };
    const schedule = () => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (stopped) return;
        try {
          onChange(read());
        } catch (error) {
          onError?.(error);
        }
      }, debounceMs);
      timer.unref?.();
    };
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // 同时监听父目录（捕获原子 rename/新建）与目标文件本身（兼容 macOS kqueue 捕获原地写入）。
      dirWatcher = watchFs(dir, { persistent: false }, (_eventType, filename) => {
        if (filename && String(filename) !== targetName) return;
        attachFileWatcher();
        schedule();
      });
      dirWatcher.on("error", (error) => {
        onError?.(error);
      });
      dirWatcher.unref?.();
      attachFileWatcher();
    } catch (error) {
      onError?.(error);
    }
    return () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      closeFileWatcher();
      if (dirWatcher) {
        try {
          dirWatcher.close();
        } catch {
          /* 忽略关闭异常 */
        }
        dirWatcher = null;
      }
    };
  }
  return {
    file,
    ensure,
    read,
    save,
    resolve(input) {
      return resolveAgentAlias(input, load());
    },
    summary() {
      return formatAgentAliasSummary(load());
    },
    watch,
  };
}
