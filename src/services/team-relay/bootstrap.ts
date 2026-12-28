import { join } from "node:path";
import type { AdapterRegistry } from "../../adapters/registry.js";
import type { ClaudeRunner } from "../../adapters/claude/runner.js";
import { inspectDoubaoCliAuth } from "../../adapters/doubao/cli-runner.js";
import type { DoubaoModeStore } from "../../adapters/doubao/config.js";
import { connectCodexDaemon } from "../../adapters/codex/reader.js";
import type { AgentAdapter } from "../../adapters/types.js";
import { createProviderRegistry } from "../../providers/registry.js";
import type { DoubaoTransport } from "../../providers/doubao/index.js";
import { createDoubaoProvider } from "../../providers/doubao/index.js";
import {
  createDoubaoHttpTransport,
  probeDoubaoAccount,
} from "../../providers/doubao/transport.js";
import { createDoubaoCredentialStore } from "../../providers/doubao/credentials.js";
import { createDoubaoBrowserLogin } from "../../providers/doubao/browser-login.js";
import { createDoubaoAccess } from "../../providers/doubao/access.js";
import type { TeamRelayStore } from "../../storage/team-relay.js";
import { createTeamRelayService, type TeamRelayService } from "./index.js";
import { createTeamSettingsStore } from "./settings.js";
import { createTeamAgentInspector } from "./agents.js";
import { createTeamDispatcher, type TeamDispatcher } from "./dispatch.js";
import { createTeamExecutor } from "./execute.js";
import type { DoubaoAccessPort } from "./types.js";

export interface TeamRelayBootstrap {
  teamRelay: TeamRelayService;
  dispatcher: TeamDispatcher;
  /** 懒加载的豆包登录态端口，供前置安装校验按需复用且不提前初始化豆包目录。 */
  doubaoAccess: DoubaoAccessPort;
  /** 懒加载的豆包传输代理，供 DoubaoAdapter 复用且不提前初始化豆包目录。 */
  doubaoTransport: DoubaoTransport;
  stop(): void;
  /** 仅用于诊断与单测确认豆包是否在首次访问前保持未初始化。 */
  isDoubaoInitialized(): boolean;
}

export function createTeamRelayBootstrap({
  dataDir,
  store,
  adapters,
  codex,
  claudeRunner,
  doubaoModeStore,
  doubaoCliRunner,
}: {
  dataDir: string;
  store: TeamRelayStore;
  adapters: Pick<AdapterRegistry, "list">;
  codex: AgentAdapter;
  claudeRunner: ClaudeRunner;
  doubaoModeStore?: DoubaoModeStore;
  doubaoCliRunner?: ClaudeRunner;
}): TeamRelayBootstrap {
  const doubaoDirectory = join(dataDir, "doubao");
  type DoubaoRuntime = {
    access: ReturnType<typeof createDoubaoAccess>;
    transport: ReturnType<typeof createDoubaoHttpTransport>;
  };
  let doubaoRuntime: DoubaoRuntime | null = null;
  let disposed = false;

  function ensureDoubao(): DoubaoRuntime {
    if (doubaoRuntime) return doubaoRuntime;
    const credentials = createDoubaoCredentialStore(doubaoDirectory);
    const access = createDoubaoAccess({
      store: credentials,
      login: createDoubaoBrowserLogin(doubaoDirectory),
      probe: probeDoubaoAccount,
    });
    if (disposed) access.dispose();
    const transport = createDoubaoHttpTransport({ credentials });
    doubaoRuntime = { access, transport };
    return doubaoRuntime;
  }

  // 豆包登录与传输按需懒初始化：未触达豆包设置或路由时不创建私有目录与状态对象。
  const lazyDoubaoAccess: DoubaoAccessPort = {
    status: () => ensureDoubao().access.status(),
    start: () => ensureDoubao().access.start(),
    check: () => ensureDoubao().access.check(),
    cancel: () => ensureDoubao().access.cancel(),
    logout: () => ensureDoubao().access.logout(),
  };

  const lazyDoubaoTransport: DoubaoTransport = {
    chat: (input) => ensureDoubao().transport.chat(input),
  };

  const providers = createProviderRegistry([
    createDoubaoProvider({
      transport: lazyDoubaoTransport,
      modeStore: doubaoModeStore,
      cliRunner: doubaoCliRunner,
    }),
  ]);

  const teamRelay = createTeamRelayService({
    providers,
    doubao: lazyDoubaoAccess,
    sessionTargets: adapters
      .list()
      .map((item) => item.agent)
      .filter((id) => id === "claude" || id === "codex"),
    settingsStore: createTeamSettingsStore(
      join(dataDir, "team-relay-settings.json"),
    ),
    inspectAgents: createTeamAgentInspector({
      doubaoStatus: () => lazyDoubaoAccess.status(),
      doubaoMode: doubaoModeStore ? () => doubaoModeStore.mode() : undefined,
      inspectDoubaoCli: doubaoCliRunner
        ? async () => {
            const cli = await inspectDoubaoCliAuth(doubaoCliRunner, {}, {
              timeoutMs: 10_000,
              skipPathCheck: true,
            });
            return {
              state:
                cli.state === "connected"
                  ? "connected"
                  : cli.state === "expired"
                    ? "expired"
                    : cli.state === "signed_out"
                      ? "signed_out"
                      : "unavailable",
              message: cli.message,
            };
          }
        : undefined,
      runClaude: claudeRunner,
      connectCodex: () => connectCodexDaemon({ timeoutMs: 5000 }),
    }),
  });

  const executor = createTeamExecutor({
    providers,
    codex,
    runClaude: claudeRunner,
  });
  const dispatcher = createTeamDispatcher({
    store,
    preset: teamRelay.preset,
    available: teamRelay.availableTargetIds,
    execute: executor.execute,
  });

  return {
    teamRelay,
    dispatcher,
    doubaoAccess: lazyDoubaoAccess,
    doubaoTransport: lazyDoubaoTransport,
    stop() {
      disposed = true;
      dispatcher.stop();
      executor.stop();
      doubaoRuntime?.access.dispose();
    },
    isDoubaoInitialized: () => doubaoRuntime !== null,
  };
}
