import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { Agent } from "../../storage/types.js";
import type { NotificationCredentialService } from "../credentials.js";
import {
  discoverNotifySkills,
  safeSkillFile,
  type NotifySkillEntry,
} from "../notify-skill-registry.js";
import {
  CREATOR_FILES,
  CREATOR_SKILL,
  NOTIFICATION_SKILL,
  type SetupItem,
  type SetupVersionState,
} from "./types.js";

const LEGACY_FILE_KEYS: Record<string, string> = {
  "SKILL.md": "skill",
  "send.mjs": "sender",
  "open.mjs": "launcher",
  "directory.mjs": "directory",
  "start.mjs": "starter",
};

export const digest = (content: string | null) =>
  createHash("sha256").update(content ?? "").digest("hex");

export interface SetupCommon {
  read(file: string): string | null;
  backup(file: string): string | undefined;
  write(file: string, content: string, mode?: number): void;
  notificationItem(): SetupItem;
  fixNotification(item: SetupItem): SetupItem;
  pushServerItem(): SetupItem | null;
  catalog(): NotifySkillEntry[];
  optionalSkills(value: unknown): string[];
  registeredItem(agent: Agent, name: string): SetupItem;
  fixRegistered(agent: Agent, item: SetupItem, name: string): SetupItem;
  creatorItem(agent: Agent): SetupItem;
  fixCreator(agent: Agent, item: SetupItem): SetupItem;
  skillItem(agent: Agent, name?: string): SetupItem;
  fixSkill(agent: Agent, item: SetupItem, name?: string): SetupItem;
  installedOptionalSkills(agent: Agent): string[];
  readState(): SetupVersionState;
  writeState(state: SetupVersionState): void;
}

export function createSetupCommon({
  platform,
  skillsDir,
  skillTarget,
  notificationCredentials,
  pushServerStatus,
  supportedNotifyAgents,
  stateFile,
  now,
}: {
  platform: NodeJS.Platform;
  skillsDir: string;
  skillTarget: Partial<Record<Agent, string>>;
  notificationCredentials: Pick<NotificationCredentialService, "ensure" | "status">;
  pushServerStatus?: () => {
    listening: boolean;
    host: string;
    port: number;
    error: string | null;
  };
  supportedNotifyAgents: () => readonly string[];
  stateFile?: string;
  now: () => number;
}): SetupCommon {
  const read = (file: string) => {
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };

  function backup(file: string): string | undefined {
    if (!existsSync(file)) return undefined;
    const target = `${file}.agent-relay-${now()}.bak`;
    copyFileSync(file, target);
    return target;
  }

  function write(file: string, content: string, mode?: number) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, mode === undefined ? undefined : { mode });
    if (mode !== undefined && platform !== "win32") chmodSync(file, mode);
  }

  function packagedSkill(name = NOTIFICATION_SKILL) {
    return read(join(skillsDir, name, "SKILL.md"));
  }

  function targetSkill(agent: Agent, name: string) {
    const base = skillTarget[agent];
    if (!base) throw new TypeError(`${agent} 无本机前置安装 Skill 目录`);
    return join(dirname(dirname(base)), name, "SKILL.md");
  }

  // 通知凭证是 Claude/Codex/Antigravity 共用的明文客户端配置，安装时自动生成，供通知 Skill 直接读取。
  function notificationItem(): SetupItem {
    const status = notificationCredentials.status();
    if (status.configured)
      return { key: "notification", status: "ok", message: "通知凭证已就绪" };
    return {
      key: "notification",
      status: "missing",
      message: "通知凭证未生成，安装时自动生成",
    };
  }

  function fixNotification(_item: SetupItem): SetupItem {
    const { created } = notificationCredentials.ensure();
    return { ...notificationItem(), action: created ? "installed" : "skipped" };
  }

  function pushServerItem(): SetupItem | null {
    if (!pushServerStatus) return null;
    const state = pushServerStatus();
    if (state.listening) {
      return {
        key: "push_server",
        status: "ok",
        message: `本机通知与桥接服务已监听 ${state.host}:${state.port}`,
      };
    }
    return {
      key: "push_server",
      status: "unavailable",
      message: `本机通知与桥接服务未监听（${state.host}:${state.port}）${state.error ? `：${state.error}` : "；请检查端口占用后重启 DSH"}`,
    };
  }

  const catalog = () => discoverNotifySkills(skillsDir, supportedNotifyAgents());

  function optionalSkills(value: unknown): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((name) => typeof name !== "string"))
      throw new TypeError("可选 Skill 参数无效");
    const entries = catalog();
    for (const name of value) {
      const entry = entries.find((item) => item.name === name);
      if (!entry) throw new TypeError(`未登记的可选 Skill：${name}`);
      if (!entry.available) throw new TypeError(`${name} ${entry.reason}`);
    }
    return [...new Set(value)] as string[];
  }

  function registeredItem(agent: Agent, name: string): SetupItem {
    const entry = catalog().find((item) => item.name === name);
    if (!entry?.available)
      return {
        key: name,
        status: "unavailable",
        message: entry?.reason ?? "Skill 未登记",
      };
    const dir = dirname(targetSkill(agent, name));
    if (!existsSync(dir))
      return { key: name, status: "missing", message: `${name} 未安装` };
    if (entry.files.some((file) => !safeSkillFile(dir, file)))
      return {
        key: name,
        status: "conflict",
        message: `${name} 安装路径包含符号链接，不自动覆盖`,
      };
    const installed = entry.files.map((file) => read(join(dir, file)));
    const source = entry.files.map((file) => read(join(skillsDir, name, file)));
    if (installed.every((value, i) => value === source[i]))
      return {
        key: name,
        status: "ok",
        message: `${name} 全部登记文件匹配当前插件`,
      };
    let record: Record<string, any> | null = null;
    try {
      record = JSON.parse(read(join(dir, ".agent-relay-skill.json")) ?? "null");
    } catch {
      /* 冲突提示 */
    }
    if (
      installed.some(
        (value, i) =>
          value !== null &&
          value !== source[i] &&
          (!record ||
            typeof record !== "object" ||
            digest(value) !==
              (record.files?.[entry.files[i]!] ??
                record[LEGACY_FILE_KEYS[entry.files[i]!] ?? ""])),
      )
    )
      return {
        key: name,
        status: "conflict",
        message: `${name} 文件被人工修改或未受安装管理，不自动覆盖`,
      };
    return {
      key: name,
      status: "outdated",
      message: `${name} 需要更新或补齐登记文件`,
    };
  }

  function fixRegistered(agent: Agent, item: SetupItem, name: string): SetupItem {
    const entry = catalog().find((value) => value.name === name);
    const before = registeredItem(agent, name);
    if (!entry?.available || ["conflict", "unavailable"].includes(before.status))
      return { ...before, action: "none" };
    const dir = dirname(targetSkill(agent, name));
    const files: Record<string, string> = {};
    let backupPath: string | undefined;
    for (const file of entry.files) {
      const content = read(join(skillsDir, name, file));
      if (content === null)
        return {
          key: name,
          status: "unavailable",
          action: "none",
          message: "安装源文件已变化，请重新检查",
        };
      const saved = backup(join(dir, file));
      backupPath ??= saved;
      write(join(dir, file), content);
      files[file] = digest(content);
    }
    const manifest = join(dir, ".agent-relay-skill.json");
    backup(manifest);
    write(manifest, JSON.stringify({ format: 2, files }) + "\n");
    return {
      ...registeredItem(agent, name),
      action: item.status === "missing" ? "installed" : "updated",
      backup: backupPath,
    };
  }

  function creatorItem(agent: Agent): SetupItem {
    const key = CREATOR_SKILL;
    const dir = dirname(targetSkill(agent, key));
    const source = CREATOR_FILES.map((file) => read(join(skillsDir, key, file)));
    if (source.some((value) => value === null))
      return {
        key,
        status: "unavailable",
        message:
          "插件缺少 create-agent-notify 的说明、接入契约或安装脚本，请更新插件",
      };
    const installed = CREATOR_FILES.map((file) => read(join(dir, file)));
    if (installed.every((value) => value === null))
      return {
        key,
        status: "missing",
        message: "未安装 create-agent-notify；安装 / 修复时自动安装（必装）",
      };
    if (installed.every((value, i) => value === source[i]))
      return {
        key,
        status: "ok",
        message:
          "create-agent-notify 已安装，说明、接入契约与安装脚本均匹配当前插件",
      };
    let record: { format?: number; files?: Record<string, string> } | null = null;
    try {
      record = JSON.parse(
        read(join(dir, ".create-agent-notify-install.json")) ?? "null",
      );
    } catch {
      /* 提示冲突 */
    }
    if (
      installed.some(
        (value, i) =>
          value !== null &&
          value !== source[i] &&
          (record?.format !== 1 ||
            !record.files ||
            record.files[CREATOR_FILES[i]!] !== digest(value)),
      )
    )
      return {
        key,
        status: "conflict",
        message:
          "create-agent-notify 已被人工修改或未纳管，请核对后处理；不会自动覆盖",
      };
    return {
      key,
      status: "outdated",
      message: "create-agent-notify 需要更新或补齐文件，请点击安装 / 修复",
    };
  }

  function fixCreator(agent: Agent, item: SetupItem): SetupItem {
    const dir = dirname(targetSkill(agent, CREATOR_SKILL));
    const sources = CREATOR_FILES.map((file) =>
      read(join(skillsDir, CREATOR_SKILL, file)),
    );
    if (sources.some((value) => value === null))
      return { ...creatorItem(agent), action: "none" };
    let backupPath: string | undefined;
    const files: Record<string, string> = {};
    for (const [i, file] of CREATOR_FILES.entries()) {
      const saved = backup(join(dir, file));
      backupPath ??= saved;
      write(join(dir, file), sources[i]!);
      files[file] = digest(sources[i]!);
    }
    const manifest = join(dir, ".create-agent-notify-install.json");
    backup(manifest);
    write(manifest, JSON.stringify({ format: 1, files }) + "\n");
    return {
      ...creatorItem(agent),
      action: item.status === "missing" ? "installed" : "updated",
      backup: backupPath,
    };
  }

  function skillItem(agent: Agent, name = NOTIFICATION_SKILL): SetupItem {
    if (name === CREATOR_SKILL) return creatorItem(agent);
    if (name !== NOTIFICATION_SKILL) return registeredItem(agent, name);
    const packaged = packagedSkill();
    const sender = read(join(skillsDir, name, "send.mjs"));
    if (packaged === null || sender === null)
      return {
        key: "skill",
        status: "unavailable",
        message: "插件缺少通知 Skill 文件，请重新构建并重启 DSH 宿主",
      };
    const target = targetSkill(agent, name);
    const installed = read(target);
    if (installed === null)
      return { key: "skill", status: "missing", message: `未安装 ${name}` };
    if (
      installed.trim() !== packaged.trim() ||
      read(join(dirname(target), "send.mjs")) !== sender
    )
      return {
        key: "skill",
        status: "outdated",
        message: `${name} 与当前插件不一致，请安装 / 修复`,
      };
    return {
      key: "skill",
      status: "ok",
      message: `${name} 已安装，说明与发送脚本均匹配当前插件`,
    };
  }

  function fixSkill(
    agent: Agent,
    item: SetupItem,
    name = NOTIFICATION_SKILL,
  ): SetupItem {
    if (name === CREATOR_SKILL) return fixCreator(agent, item);
    if (name !== NOTIFICATION_SKILL) return fixRegistered(agent, item, name);
    const dir = dirname(targetSkill(agent, name));
    const content = packagedSkill();
    const sender = read(join(skillsDir, name, "send.mjs"));
    if (content === null || sender === null)
      return { ...skillItem(agent), action: "none" };
    const skillBackup = backup(join(dir, "SKILL.md"));
    const senderBackup = backup(join(dir, "send.mjs"));
    write(join(dir, "SKILL.md"), content);
    write(join(dir, "send.mjs"), sender);
    return {
      ...skillItem(agent),
      action: item.status === "missing" ? "installed" : "updated",
      backup: skillBackup ?? senderBackup,
    };
  }

  function installedOptionalSkills(agent: Agent): string[] {
    return catalog()
      .filter(
        (entry) =>
          entry.available && registeredItem(agent, entry.name).status !== "missing",
      )
      .map((entry) => entry.name);
  }

  function readState(): SetupVersionState {
    if (!stateFile) {
      return {
        last_seen_version: null,
        previous_version: null,
        dismissed_version: null,
        last_synced_version: null,
        last_checked_at: null,
      };
    }
    try {
      const raw = read(stateFile);
      if (!raw) throw new Error("empty");
      const parsed = JSON.parse(raw) as Partial<SetupVersionState>;
      return {
        last_seen_version:
          typeof parsed.last_seen_version === "string"
            ? parsed.last_seen_version
            : null,
        previous_version:
          typeof parsed.previous_version === "string"
            ? parsed.previous_version
            : null,
        dismissed_version:
          typeof parsed.dismissed_version === "string"
            ? parsed.dismissed_version
            : null,
        last_synced_version:
          typeof parsed.last_synced_version === "string"
            ? parsed.last_synced_version
            : null,
        last_checked_at:
          typeof parsed.last_checked_at === "number"
            ? parsed.last_checked_at
            : null,
      };
    } catch {
      return {
        last_seen_version: null,
        previous_version: null,
        dismissed_version: null,
        last_synced_version: null,
        last_checked_at: null,
      };
    }
  }

  function writeState(state: SetupVersionState): void {
    if (!stateFile) return;
    mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
    const temp = `${stateFile}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    if (platform !== "win32") chmodSync(temp, 0o600);
    renameSync(temp, stateFile);
  }

  return {
    read,
    backup,
    write,
    notificationItem,
    fixNotification,
    pushServerItem,
    catalog,
    optionalSkills,
    registeredItem,
    fixRegistered,
    creatorItem,
    fixCreator,
    skillItem,
    fixSkill,
    installedOptionalSkills,
    readState,
    writeState,
  };
}
