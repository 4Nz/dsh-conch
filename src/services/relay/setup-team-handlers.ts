import type { DoubaoAccessAction } from "../team-relay/types.js";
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
  | "setup_dismiss_notice",
  EndpointHandler
> {
  const { teamRelay, setup, agent } = ctx;

  function requireTeamRelay() {
    if (!teamRelay) throw new Error("TeamRelay 未就绪");
    return teamRelay;
  }

  function requireSetup() {
    if (!setup) throw new Error("前置安装接入未就绪");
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
  };
}
