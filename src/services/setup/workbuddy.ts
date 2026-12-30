import { accessSync, constants, existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { resolveWorkBuddySkillsDir } from "../../adapters/workbuddy/paths.js";
import type { WorkBuddyAccessService } from "../../providers/workbuddy/index.js";
import type { SetupCommon } from "./common.js";
import { CREATOR_SKILL, type SetupItem, type SetupReport } from "./types.js";

function inspectWritableDirectory(targetDir: string): SetupItem {
  try {
    if (existsSync(targetDir)) {
      if (!statSync(targetDir).isDirectory()) {
        return {
          key: "workbuddy_skills_dir",
          status: "unavailable",
          message: `WorkBuddy 本地技能路径不是目录，无法写入：${targetDir}`,
        };
      }
      accessSync(targetDir, constants.W_OK);
      return {
        key: "workbuddy_skills_dir",
        status: "ok",
        message: `WorkBuddy 本地技能目录可写（${targetDir}）`,
      };
    }
    let probe = dirname(targetDir);
    while (probe && !existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (!existsSync(probe) || !statSync(probe).isDirectory()) {
      return {
        key: "workbuddy_skills_dir",
        status: "unavailable",
        message: `WorkBuddy 本地技能目录的上级路径不可用：${targetDir}`,
      };
    }
    accessSync(probe, constants.W_OK);
    return {
      key: "workbuddy_skills_dir",
      status: "ok",
      message: `WorkBuddy 本地技能目录可创建并写入（${targetDir}）`,
    };
  } catch {
    return {
      key: "workbuddy_skills_dir",
      status: "unavailable",
      message: `WorkBuddy 本地技能目录无写权限：${targetDir}`,
    };
  }
}

function buildWorkBuddyChannelItem(view: {
  mode?: string;
  state: string;
  message: string;
}): SetupItem {
  if (view.state === "authorized") {
    return { key: "workbuddy_auth", status: "ok", message: view.message };
  }
  if (view.state === "expired") {
    return { key: "workbuddy_auth", status: "outdated", message: view.message };
  }
  if (view.state === "offline" || view.state === "unavailable") {
    return { key: "workbuddy_auth", status: "unavailable", message: view.message };
  }
  return {
    key: "workbuddy_auth",
    status: "missing",
    message:
      view.message ||
      (view.mode === "remote-channel"
        ? "WorkBuddy 远程通道尚未就绪；请点击「重新检测」核对飞书通道与 lark-cli 状态"
        : "尚未完成 WorkBuddy 开放平台 OAuth 2.1 授权"),
  };
}

/**
 * WorkBuddy 本地 Skill 目录前置安装提供者：
 * 不要求 WorkBuddy CLI 二进制，仅校验本地技能目录可写性与当前双模式通道状态，
 * 并向 `~/.workbuddy/skills`（或 `WORKBUDDY_CONFIG_DIR/skills`）安装核心技能
 * （`dsh-notify`、`create-agent-notify`）及选装跨 Agent 接力技能。
 */
export function createWorkBuddySetupProvider({
  common,
  workbuddyAccess,
  homeDir,
  env,
  platform,
}: {
  common: SetupCommon;
  workbuddyAccess?: WorkBuddyAccessService;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}) {
  const skillsDir = resolveWorkBuddySkillsDir({ env, homeDir, platform });

  async function check(
    selected: string[] = [],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const dirItem = inspectWritableDirectory(skillsDir);
    const blocking = dirItem.status === "unavailable";
    const items: SetupItem[] = [dirItem];
    const nextSteps: string[] = [];
    let wbView;
    if (workbuddyAccess) {
      wbView =
        workbuddyAccess.mode() === "remote-channel"
          ? await workbuddyAccess.discoverRemote(false)
          : workbuddyAccess.status();
      items.push(buildWorkBuddyChannelItem(wbView));
      if (wbView.state !== "authorized") {
        nextSteps.push(
          wbView.mode === "remote-channel"
            ? "WorkBuddy 本地技能已可安装；如需其他 Agent 主动联系 WorkBuddy，请确保飞书远程通道与本机 lark-cli 已就绪"
            : "WorkBuddy 本地技能已可安装；如需其他 Agent 主动联系 WorkBuddy，请完成开放平台 OAuth 2.1 授权",
        );
      }
    }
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
      blocking,
      report: {
        agent: "workbuddy",
        overall: "ok",
        version: null,
        items,
        ...(wbView ? { workbuddy_auth: wbView } : {}),
        workbuddy_skills_dir: skillsDir,
        next_steps: nextSteps,
      },
    };
  }

  async function install(
    selected: string[],
  ): Promise<{ report: SetupReport; blocking: boolean }> {
    const filtered = selected.filter((name) => name !== "workbuddy-notify");
    const { report, blocking } = await check(filtered);
    if (blocking) {
      report.items = report.items.map((item) =>
        item.key === "notification"
          ? common.fixNotification(item)
          : { ...item, action: "none" },
      );
      return { report, blocking: true };
    }
    const fixed: SetupItem[] = [];
    for (const item of report.items) {
      if (item.status === "ok") fixed.push({ ...item, action: "skipped" });
      else if (
        item.status === "conflict" ||
        item.status === "unavailable" ||
        item.key === "workbuddy_auth" ||
        item.key === "workbuddy_skills_dir"
      )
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
    return { report, blocking: false };
  }

  return {
    check,
    install,
    skillsDir,
  };
}
