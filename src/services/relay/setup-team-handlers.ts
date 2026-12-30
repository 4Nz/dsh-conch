import {
  DEFAULT_DOUBAO_MODE_CONFIG,
  parseDoubaoCliModel,
  parseDoubaoCliPermissionMode,
  parseDoubaoMode,
} from "../../adapters/doubao/config.js";
import type { DoubaoAccessAction } from "../team-relay/types.js";
import type { WorkBuddySetupAction } from "../setup/types.js";
import type { EndpointHandler, RelayContext } from "./types.js";
import { integer } from "./validators.js";

export function createSetupAndTeamHandlers(
  ctx: RelayContext,
): Record<
  | "team_settings"
  | "team_settings_save"
  | "team_agents"
  | "team_doubao"
  | "setup_check"
  | "setup_install"
  | "setup_uninstall"
  | "setup_probe_start"
  | "setup_probe_status"
  | "setup_overview"
  | "setup_sync"
  | "setup_dismiss_notice"
  | "setup_doubao_mode"
  | "setup_doubao_cli_install"
  | "setup_doubao_cli_install_status"
  | "setup_doubao_cli_login"
  | "setup_workbuddy",
  EndpointHandler
> {
  const { teamRelay, setup, doubaoMode, agent } = ctx;

  function requireTeamRelay() {
    if (!teamRelay) throw new Error("TeamRelay 未就绪");
    return teamRelay;
  }

  function requireSetup() {
    if (!setup) throw new Error("Conch 海螺配置服务未就绪");
    return setup;
  }

  return {
    team_settings: () => requireTeamRelay().settings(),
    team_settings_save: (args) =>
      requireTeamRelay().saveSettings(
        args.preset,
        integer(args.revision, "revision", 0, Number.MAX_SAFE_INTEGER),
      ),
    team_agents: () => requireTeamRelay().inspectAgents(),
    team_doubao(args) {
      if (
        typeof args.action !== "string" ||
        !["status", "login", "check", "cancel", "logout"].includes(args.action)
      )
        throw new TypeError("豆包操作无效");
      return requireTeamRelay().doubao(args.action as DoubaoAccessAction);
    },
    setup_check: (args) =>
      requireSetup().check(agent(args.agent), args.optional_skills),
    setup_install: (args) =>
      requireSetup().install(
        agent(args.agent),
        args.optional_skills,
        args.enable_agy_sandbox,
        typeof args.agy_sandbox_revision === "string"
          ? args.agy_sandbox_revision
          : undefined,
      ),
    setup_uninstall: () => requireSetup().uninstall(),
    setup_probe_start: () => requireSetup().probeStart(),
    setup_probe_status: () => requireSetup().probeStatus(),
    setup_overview: (args) =>
      requireSetup().overview({ refresh: args.refresh === true }),
    setup_sync: () => requireSetup().syncConfigured(),
    setup_dismiss_notice: () => requireSetup().dismissNotice(),
    setup_doubao_mode(args) {
      const hasPatch =
        args.mode !== undefined ||
        args.cli_model !== undefined ||
        args.cli_permission_mode !== undefined;
      if (!hasPatch) {
        if (setup) return setup.doubaoMode();
        return {
          ...DEFAULT_DOUBAO_MODE_CONFIG,
          mode: doubaoMode ? doubaoMode() : "web",
        };
      }
      return requireSetup().setDoubaoMode({
        ...(args.mode !== undefined ? { mode: parseDoubaoMode(args.mode) } : {}),
        ...(args.cli_model !== undefined
          ? { cli_model: parseDoubaoCliModel(args.cli_model) }
          : {}),
        ...(args.cli_permission_mode !== undefined
          ? {
              cli_permission_mode: parseDoubaoCliPermissionMode(
                args.cli_permission_mode,
              ),
            }
          : {}),
      });
    },
    setup_doubao_cli_install: () => requireSetup().startDoubaoCliInstall(),
    setup_doubao_cli_install_status: () => requireSetup().doubaoCliInstallStatus(),
    setup_doubao_cli_login: () => requireSetup().launchDoubaoCliLogin(),
    setup_workbuddy(args) {
      const action =
        args.action === undefined ? "status" : args.action;
      if (
        typeof action !== "string" ||
        ![
          "status",
          "set_mode",
          "discover",
          "test_connection",
          "save_config",
          "reset_config",
          "auth_start",
          "auth_complete",
          "auth_cancel",
          "check",
          "disconnect",
        ].includes(action)
      ) {
        throw new TypeError("WorkBuddy 配置操作无效");
      }
      return requireSetup().workbuddy(action as WorkBuddySetupAction, args);
    },
  };
}
