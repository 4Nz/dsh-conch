import { resolveWorkBuddySkillsDir } from "../../adapters/workbuddy/paths.js";
import type { SetupCommon } from "./common.js";
import { CREATOR_SKILL, type SetupItem, type SetupReport } from "./types.js";

/**
 * WorkBuddy 本地 Skill 目录前置安装提供者：
 * 向 `~/.workbuddy/skills`（或 `WORKBUDDY_CONFIG_DIR/skills`）安装核心回传技能（`dsh-notify`、`create-agent-notify`）
 * 及选装的跨 Agent 接力技能（`codex-notify`、`claude-notify`、`agy-notify`、`hermes-notify`、`grok-notify`、`doubao-notify` 等）。
 */
export function createWorkBuddySetupProvider({
  common,
  homeDir,
  env,
  platform,
}: {
  common: SetupCommon;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}) {
  const skillsDir = resolveWorkBuddySkillsDir({ env, homeDir, platform });

  async function check(
    selected: string[] = [],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const items: SetupItem[] = [];
    const server = common.pushServerItem();
    if (server) items.push(server);
    items.push(
      common.notificationItem(),
      common.skillItem("workbuddy"),
      common.creatorItem("workbuddy"),
    );
    const filtered = selected.filter((name) => name !== "workbuddy-notify");
    items.push(...filtered.map((name) => common.skillItem("workbuddy", name)));
    return {
      blocking: false,
      report: {
        agent: "workbuddy",
        overall: "ok",
        version: null,
        items,
        workbuddy_skills_dir: skillsDir,
        next_steps: [],
      },
    };
  }

  async function install(
    selected: string[],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const filtered = selected.filter((name) => name !== "workbuddy-notify");
    const { report, blocking } = await check(filtered);
    const fixed: SetupItem[] = [];
    for (const item of report.items) {
      if (item.status === "ok") fixed.push({ ...item, action: "skipped" });
      else if (item.status === "conflict" || item.status === "unavailable")
        fixed.push({ ...item, action: "none" });
      else if (item.key === "notification")
        fixed.push(common.fixNotification(item));
      else if (item.key === "skill")
        fixed.push(common.fixSkill("workbuddy", item));
      else if (item.key === CREATOR_SKILL || filtered.includes(item.key))
        fixed.push(common.fixSkill("workbuddy", item, item.key));
      else fixed.push({ ...item, action: "none" });
    }
    report.items = fixed;
    return { report, blocking };
  }

  return {
    check,
    install,
    skillsDir,
  };
}
