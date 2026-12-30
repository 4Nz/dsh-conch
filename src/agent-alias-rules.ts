// 设置页与服务端共用名称归属规则，内置名称始终归原 Agent。
export const KNOWN_ALIAS_AGENTS = ["dsh", "agy", "claude", "codex", "hermes", "grok", "doubao", "workbuddy"] as const;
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

export const MAX_ALIASES_PER_AGENT = 20;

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
  workbuddy: "workbuddy",
};

export function builtinAliasOwner(key: string): KnownAliasAgent | undefined {
  return Object.hasOwn(BUILTIN_SYNONYMS, key) ? BUILTIN_SYNONYMS[key] : undefined;
}

export function cleanAlias(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.length > 32) return null;
  return cleaned;
}

export function isUnsafeMarkdownAlias(value: string): boolean {
  return value.startsWith("@") || value.includes("`");
}

export function normalizeKey(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

export function findAgentAliasConflicts(config: {
  agents: Partial<AgentAliasConfig["agents"]>;
}): AgentAliasConflict[] {
  const owners = new Map<string, { display: string; agents: Set<KnownAliasAgent> }>();
  for (const id of KNOWN_ALIAS_AGENTS) {
    const entry = config.agents[id];
    if (!entry) continue;
    for (const rawName of [entry.display_name, ...entry.aliases]) {
      const cleaned = cleanAlias(rawName);
      if (!cleaned) continue;
      const key = normalizeKey(cleaned);
      let bucket = owners.get(key);
      if (!bucket) {
        bucket = { display: cleaned, agents: new Set() };
        const builtin = builtinAliasOwner(key);
        if (builtin) bucket.agents.add(builtin);
        owners.set(key, bucket);
      }
      bucket.agents.add(id);
    }
  }
  const conflicts: AgentAliasConflict[] = [];
  for (const { display, agents } of owners.values()) {
    if (agents.size > 1) {
      conflicts.push({
        alias: display,
        agents: KNOWN_ALIAS_AGENTS.filter((id) => agents.has(id)),
      });
    }
  }
  return conflicts;
}
