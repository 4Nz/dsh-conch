import { createElement as h, useEffect, useRef, useState } from "react";
import type { DoubaoInstallProgress } from "../adapters/doubao/mode-types.js";
import { agentName } from "./format.js";
import { SETUP_OVERVIEW_EVENT } from "./notifications.js";
import {
  pickPreferredInstallAgent,
  recommendOptionalSkills,
  summarizeSetupAgent,
  type DoubaoAccessView,
  type DoubaoModeConfig,
  type DoubaoModePatch,
  type NotifySkillEntry,
  type ProbeState,
  type RelayCall,
  type SetupDoubaoCliLoginResult,
  type SetupOverview,
  type SetupReport,
  type WorkBuddyConfigInput,
  type WorkBuddyMode,
  type WorkBuddyStatusView,
} from "./types.js";

const DEFAULT_DOUBAO_MODE_CONFIG: DoubaoModeConfig = {
  mode: "web",
  cli_model: null,
  cli_permission_mode: "ask_always",
  updated_at: null,
};

function emitSetupUpdated() {
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function" &&
    typeof Event === "function"
  ) {
    window.dispatchEvent(new Event(SETUP_OVERVIEW_EVENT));
  }
}

function sameSkillSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((item) => set.has(item));
}

function mergeSetupReportIntoOverview(
  prev: SetupOverview | null,
  targetAgent: string,
  report: SetupReport,
  ensuredSkill?: string,
): SetupOverview | null {
  if (!prev) return null;
  if (targetAgent === "workbuddy") {
    const wbInstalled = (
      Array.isArray(report.installed_optional_skills)
        ? report.installed_optional_skills
        : (prev.workbuddy?.installed_skills ?? [])
    ).filter((name) => name !== "workbuddy-notify");
    const skillItem = report.items?.find((i) => i.key === "skill");
    const creatorItem = report.items?.find((i) => i.key === "create-agent-notify");
    const coreOk =
      skillItem || creatorItem
        ? (skillItem ? skillItem.status === "ok" : true) &&
          (creatorItem ? creatorItem.status === "ok" : true)
        : report.overall !== "unavailable";
    if (!prev.workbuddy) return prev;
    return {
      ...prev,
      checked_at: Date.now(),
      workbuddy: {
        ...prev.workbuddy,
        skills_dir: report.workbuddy_skills_dir ?? prev.workbuddy.skills_dir,
        core_skills_installed: coreOk,
        installed_skills: wbInstalled,
      },
    };
  }
  if (targetAgent === "doubao") {
    const hasWbOnDoubao = Array.isArray(report.installed_optional_skills)
      ? report.installed_optional_skills.includes("workbuddy-notify")
      : (prev.workbuddy?.installed_on?.includes("doubao") ?? false);
    if (!prev.workbuddy) return prev;
    return {
      ...prev,
      checked_at: Date.now(),
      workbuddy: {
        ...prev.workbuddy,
        installed_on: [
          ...prev.workbuddy.installed_on.filter((a) => a !== "doubao"),
          ...(hasWbOnDoubao ? (["doubao"] as SetupOverview["agents"][number]["agent"][]) : []),
        ],
      },
    };
  }
  const existingRow = prev.agents.find((a) => a.agent === targetAgent);
  const existingSkills = existingRow?.installed_optional_skills ?? [];
  const resolvedSkills = Array.isArray(report.installed_optional_skills)
    ? report.installed_optional_skills
    : ensuredSkill && report.overall !== "unavailable"
      ? existingSkills.includes(ensuredSkill)
        ? existingSkills
        : [...existingSkills, ensuredSkill]
      : existingSkills;
  const items = Array.isArray(report.items) ? report.items : [];
  const nextRow = {
    agent: targetAgent as SetupOverview["agents"][number]["agent"],
    configured:
      existingRow?.configured ||
      report.overall !== "unavailable" ||
      resolvedSkills.length > 0,
    detected: existingRow?.detected ?? report.overall !== "unavailable",
    detected_reason: existingRow?.detected_reason,
    overall: report.overall ?? existingRow?.overall ?? "ok",
    version: report.version ?? existingRow?.version ?? null,
    installed_optional_skills: resolvedSkills,
    outdated: items.filter((i) => i.status === "outdated"),
    missing: items.filter((i) => i.status === "missing"),
    conflict: items.filter((i) => i.status === "conflict"),
    updated_items: existingRow?.updated_items ?? [],
    next_steps: Array.isArray(report.next_steps)
      ? report.next_steps
      : (existingRow?.next_steps ?? []),
  };
  const agents = existingRow
    ? prev.agents.map((a) => (a.agent === targetAgent ? nextRow : a))
    : [...prev.agents, nextRow];
  const doubao = prev.doubao
    ? {
        ...prev.doubao,
        installed_on: agents
          .filter((a) => a.installed_optional_skills.includes("doubao-notify"))
          .map((a) => a.agent),
      }
    : undefined;
  const keepDoubaoOnWb = prev.workbuddy?.installed_on?.includes("doubao") ?? false;
  const workbuddy = prev.workbuddy
    ? {
        ...prev.workbuddy,
        installed_on: [
          ...agents
            .filter((a) =>
              a.installed_optional_skills.includes("workbuddy-notify"),
            )
            .map((a) => a.agent),
          ...(keepDoubaoOnWb
            ? (["doubao"] as SetupOverview["agents"][number]["agent"][])
            : []),
        ],
      }
    : undefined;
  return {
    ...prev,
    checked_at: Date.now(),
    agents,
    ...(doubao ? { doubao } : {}),
    ...(workbuddy ? { workbuddy } : {}),
  };
}

export function useSetupDrawer({
  call,
  active,
  drawer,
  setDrawer,
  onOpenSetup,
  setError,
  setNotice,
}: {
  call: RelayCall;
  active?: boolean;
  drawer: string;
  setDrawer: (value: string) => void;
  onOpenSetup?: () => void;
  setError: (value: string) => void;
  setNotice: (value: string) => void;
}) {
  const isOpen = active ?? drawer === "install";
  const [installAgent, setInstallAgent] = useState("claude");
  const [notifyCatalog, setNotifyCatalog] = useState<NotifySkillEntry[]>([]);
  const [enableAgySandbox, setEnableAgySandbox] = useState(false);
  const [optionalSkills, setOptionalSkills] = useState<string[]>([]);
  const optionalTouched = useRef(false);
  const autoRecommendedWithOverview = useRef(false);
  const [installBusy, setInstallBusy] = useState(false);
  const [setupReport, setSetupReport] = useState<SetupReport | null>(null);
  const [setupOverview, setSetupOverview] = useState<SetupOverview | null>(null);
  const [recentInstalledSkills, setRecentInstalledSkills] = useState<
    Record<string, string[]>
  >({});
  const overviewSeq = useRef(0);
  const [setupSyncBusy, setSetupSyncBusy] = useState(false);
  const [probe, setProbe] = useState<ProbeState | null>(null);
  const [doubaoAuth, setDoubaoAuth] = useState<DoubaoAccessView | null>(null);
  const [doubaoModeConfig, setDoubaoModeConfig] = useState<DoubaoModeConfig>(
    DEFAULT_DOUBAO_MODE_CONFIG,
  );
  const [doubaoModeBusy, setDoubaoModeBusy] = useState(false);
  const [doubaoBusy, setDoubaoBusy] = useState(false);
  const [doubaoError, setDoubaoError] = useState("");
  const [doubaoDistributing, setDoubaoDistributing] = useState<string | null>(
    null,
  );
  const doubaoRequest = useRef(false);
  const [workbuddyStatus, setWorkbuddyStatus] =
    useState<WorkBuddyStatusView | null>(null);
  const [workbuddyDraft, setWorkbuddyDraft] = useState<{
    client_id: string;
    client_secret: string;
    redirect_uri: string;
    api_base_url: string;
    callback_input: string;
  }>({
    client_id: "",
    client_secret: "",
    redirect_uri: "http://127.0.0.1:18765/workbuddy/callback",
    api_base_url: "https://open.workbuddy.cn",
    callback_input: "",
  });
  const [workbuddyBusy, setWorkbuddyBusy] = useState(false);
  const [workbuddyTesting, setWorkbuddyTesting] = useState(false);
  const [workbuddyError, setWorkbuddyError] = useState("");
  const [workbuddyDistributing, setWorkbuddyDistributing] = useState<string | null>(
    null,
  );
  const workbuddyRequest = useRef(false);
  const [cliProgress, setCliProgress] = useState<DoubaoInstallProgress | null>(null);
  const [cliRevision, setCliRevision] = useState(0);
  const cliRequest = useRef(0);
  const cliTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [installError, setInstallError] = useState("");
  const [setupMessage, setSetupMessage] = useState("");

  function syncDoubaoModeFromOverview(overview: SetupOverview | null) {
    if (!overview?.doubao) return;
    setDoubaoModeConfig((prev) => ({
      mode: overview.doubao?.mode ?? prev.mode,
      cli_model:
        overview.doubao?.cli_model !== undefined
          ? overview.doubao.cli_model
          : prev.cli_model,
      cli_permission_mode:
        overview.doubao?.cli_permission_mode ?? prev.cli_permission_mode,
      updated_at: prev.updated_at,
    }));
  }

  async function refreshSetupOverview(refresh = false) {
    const seq = ++overviewSeq.current;
    try {
      const value = await call<SetupOverview>("setup_overview", { refresh });
      if (seq !== overviewSeq.current) return;
      if (value && Array.isArray(value.agents)) {
        setSetupOverview(value);
        setRecentInstalledSkills({});
        syncDoubaoModeFromOverview(value);
        if (value.doubao?.auth) {
          setDoubaoAuth((prev) => prev ?? value.doubao!.auth);
        }
        emitSetupUpdated();
      }
    } catch {
      /* 不阻塞主面板操作 */
    }
  }

  function recordLocalSkillInstall(
    targetAgent: string,
    report: SetupReport,
    ensuredSkill?: string,
  ) {
    overviewSeq.current += 1;
    setSetupOverview((prev) =>
      mergeSetupReportIntoOverview(prev, targetAgent, report, ensuredSkill),
    );
    if (ensuredSkill && report.overall !== "unavailable") {
      setRecentInstalledSkills((prev) => {
        const list = prev[targetAgent] ?? [];
        if (list.includes(ensuredSkill)) return prev;
        return { ...prev, [targetAgent]: [...list, ensuredSkill] };
      });
    }
    emitSetupUpdated();
  }

  function openInstallDrawer(preferredAgent?: string) {
    optionalTouched.current = false;
    autoRecommendedWithOverview.current = false;
    setEnableAgySandbox(false);
    setInstallAgent(pickPreferredInstallAgent(setupOverview, preferredAgent));
    setOptionalSkills([]);
    setInstallError("");
    setSetupMessage("");
    setSetupReport(null);
    setProbe(null);
    syncDoubaoModeFromOverview(setupOverview);
    setDoubaoAuth(setupOverview?.doubao?.auth ?? null);
    setDoubaoError("");
    setWorkbuddyError("");
    if (onOpenSetup) {
      setDrawer("");
      onOpenSetup();
    } else {
      setDrawer("install");
    }
    if (!setupOverview) void refreshSetupOverview(false);
  }

  async function syncAllSetup() {
    setSetupSyncBusy(true);
    setError("");
    setInstallError("");
    setSetupMessage("");
    try {
      const value = await call<SetupOverview>("setup_sync", {});
      if (value && Array.isArray(value.agents)) {
        overviewSeq.current += 1;
        setSetupOverview(value);
        setRecentInstalledSkills({});
        if (value.doubao?.auth) setDoubaoAuth(value.doubao.auth);
        emitSetupUpdated();
      }
      const updated = (value?.agents ?? []).reduce(
        (sum, a) => sum + (a.updated_items?.length ?? 0),
        0,
      );
      const summary = value?.needs_attention
        ? `已处理 ${updated} 项，仍有冲突或未就绪项，请逐项查看详情。`
        : updated > 0
          ? `已一键同步 ${updated} 项配置。`
          : "所有已接入 Agent 的前置配置均已是最新。";
      setNotice(summary);
      if (isOpen) {
        setSetupMessage(summary);
        if (
          installAgent !== "doubao" &&
          installAgent !== "general"
        ) {
          void call<SetupReport>("setup_check", {
            agent: installAgent,
            optional_skills: optionalSkills,
          })
            .then((report) => {
              setSetupReport(report);
              setNotifyCatalog(report.optional_skills ?? []);
            })
            .catch(() => {});
        }
      }
    } catch (e) {
      const message = (e as Error).message;
      setError(message);
      if (isOpen) setInstallError(message);
    } finally {
      setSetupSyncBusy(false);
    }
  }

  async function dismissSetupBanner() {
    setSetupSyncBusy(true);
    try {
      const value = await call<SetupOverview>("setup_dismiss_notice", {});
      if (value && Array.isArray(value.agents)) {
        overviewSeq.current += 1;
        setSetupOverview(value);
        emitSetupUpdated();
      }
    } catch {
      /* 静默 */
    } finally {
      setSetupSyncBusy(false);
    }
  }

  const activeDoubaoMode =
    doubaoModeConfig.mode ?? setupOverview?.doubao?.mode ?? "web";

  const cliOpen = isOpen && installAgent === "doubao" && activeDoubaoMode === "cli";

  // 切回配置页只读恢复进度。安装仅由按钮启动，不在 effect 或重试查询中发起。
  async function watchCliInstall(start: boolean, request: number, wasRunning = false) {
    try {
      const result = await call<DoubaoInstallProgress>(
        start ? "setup_doubao_cli_install" : "setup_doubao_cli_install_status", {},
      );
      if (request !== cliRequest.current) return;
      if (!result?.stage) throw new Error("缺少安装状态");
      setCliProgress(result);
      if (["checking", "installing", "verifying"].includes(result.stage)) {
        cliTimer.current = setTimeout(() => void watchCliInstall(false, request, true), 900);
      } else if (start || wasRunning) {
        setCliRevision(value => value + 1);
        void refreshSetupOverview(true);
      }
    } catch {
      if (request !== cliRequest.current) return;
      setCliProgress({ stage: "failed", elapsed: 0, message: "无法确认安装进度，请重新检测后再试。" });
    }
  }

  useEffect(() => {
    if (!cliOpen) return;
    void watchCliInstall(false, ++cliRequest.current);
    return () => {
      cliRequest.current++;
      if (cliTimer.current !== undefined) clearTimeout(cliTimer.current);
    };
  }, [cliOpen]);

  function installDoubaoCli() {
    if (!cliOpen || installBusy || doubaoModeBusy) return;
    setInstallError("");
    setSetupMessage("");
    setCliProgress({ stage: "checking", elapsed: 0, message: "" });
    void watchCliInstall(true, ++cliRequest.current);
  }

  // WorkBuddy 双模式通道状态单独按页签打开拉取，避免勾选 Skill 复选框时重复探测通道。
  useEffect(() => {
    if (!isOpen || installAgent !== "workbuddy") return;
    let live = true;
    setWorkbuddyError("");
    void call<WorkBuddyStatusView>("setup_workbuddy", { action: "status" })
      .then((view) => {
        if (!live || !view) return;
        setWorkbuddyStatus(view);
        setWorkbuddyDraft((prev) => ({
          ...prev,
          client_id: view.config?.client_id ?? prev.client_id,
          client_secret: "",
          redirect_uri:
            view.config?.redirect_uri || "http://127.0.0.1:18765/workbuddy/callback",
          api_base_url:
            view.config?.api_base_url || "https://open.workbuddy.cn",
        }));
      })
      .catch((e) => {
        if (live) setWorkbuddyError((e as Error).message);
      });
    return () => {
      live = false;
    };
  }, [isOpen, installAgent]);

  useEffect(() => {
    if (!isOpen) return;
    let live = true;
    setInstallError("");
    setSetupMessage("");
    if (installAgent === "general") {
      setSetupReport(null);
      return () => {
        live = false;
      };
    }
    if (installAgent === "doubao" && activeDoubaoMode === "web") {
      setSetupReport(null);
      void call<DoubaoAccessView>("team_doubao", { action: "status" })
        .then((view) => {
          if (!live) return;
          if (view && typeof view.state === "string") setDoubaoAuth(view);
        })
        .catch((e) => {
          if (live) setDoubaoError((e as Error).message);
        });
      return () => {
        live = false;
      };
    }
    setSetupReport(null);
    void call<SetupReport>("setup_check", {
      agent: installAgent,
      optional_skills: optionalSkills,
    })
      .then((value) => {
        if (!live) return;
        const catalog = value.optional_skills ?? [];
        const installed = Array.isArray(value.installed_optional_skills)
          ? value.installed_optional_skills
          : [];
        if (!optionalTouched.current) {
          const recommended = recommendOptionalSkills(
            installAgent,
            catalog,
            installed,
            setupOverview,
          );
          if (setupOverview) autoRecommendedWithOverview.current = true;
          if (
            recommended.length > 0 &&
            !sameSkillSet(recommended, optionalSkills)
          ) {
            if (setupOverview) optionalTouched.current = true;
            setNotifyCatalog(catalog);
            setOptionalSkills(recommended);
            return;
          }
        }
        setSetupReport(value);
        if (value.doubao_auth) setDoubaoAuth(value.doubao_auth);
        else if (setupOverview?.doubao?.auth)
          setDoubaoAuth(setupOverview.doubao.auth);
        setNotifyCatalog(catalog);
      })
      .catch((e) => {
        if (live) setInstallError((e as Error).message);
      });
    return () => {
      live = false;
    };
  }, [isOpen, installAgent, optionalSkills, activeDoubaoMode, cliRevision]);

  // 若 setupOverview 晚于首次 setup_check 到达且用户尚未手动改过勾选，按本机探测结果自动补全推荐 Skill。
  useEffect(() => {
    if (
      !isOpen ||
      (installAgent === "doubao" && activeDoubaoMode === "web") ||
      installAgent === "general" ||
      !setupOverview ||
      !setupReport ||
      (setupReport.agent && setupReport.agent !== installAgent) ||
      optionalTouched.current ||
      autoRecommendedWithOverview.current ||
      notifyCatalog.length === 0
    ) {
      return;
    }
    autoRecommendedWithOverview.current = true;
    const installed = setupReport.installed_optional_skills ?? [];
    const recommended = recommendOptionalSkills(
      installAgent,
      notifyCatalog,
      installed,
      setupOverview,
    );
    if (recommended.length > 0 && !sameSkillSet(recommended, optionalSkills)) {
      optionalTouched.current = true;
      setOptionalSkills(recommended);
    }
  }, [
    isOpen,
    installAgent,
    activeDoubaoMode,
    setupOverview,
    notifyCatalog,
    setupReport,
  ]);

  // 连通测试进行中时每 2 秒刷新一次结果。
  useEffect(() => {
    if (!isOpen || probe?.status !== "waiting") return;
    const timer = setInterval(() => {
      void call<ProbeState>("setup_probe_status").then(setProbe).catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [isOpen, probe?.status]);

  // 豆包独立浏览器登录进行中时每 1.5 秒轮询登录态；状态切换后自动刷新总览与当前页检查报告。
  useEffect(() => {
    if (!isOpen || doubaoAuth?.state !== "logging_in") return;
    let stopped = false;
    let pending = false;
    const timer = setInterval(async () => {
      if (pending || doubaoRequest.current) return;
      pending = true;
      try {
        const view = await call<DoubaoAccessView>("team_doubao", {
          action: "status",
        });
        if (stopped) return;
        setDoubaoAuth(view);
        if (view.state !== "logging_in") {
          if (installAgent !== "doubao") {
            void call<SetupReport>("setup_check", {
              agent: installAgent,
              optional_skills: optionalSkills,
            })
              .then((report) => {
                if (stopped) return;
                setSetupReport(report);
                setDoubaoAuth(report.doubao_auth ?? view);
                setNotifyCatalog(report.optional_skills ?? []);
              })
              .catch(() => {});
          }
          void refreshSetupOverview(true);
        }
      } catch {
        if (!stopped) setDoubaoError("豆包登录状态读取失败，请重新检测。");
      } finally {
        pending = false;
      }
    }, 1500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [isOpen, doubaoAuth?.state, installAgent, optionalSkills]);

  // WorkBuddy OAuth 本机回环回调监听中时每 1.5 秒轮询授权状态。
  useEffect(() => {
    if (
      !isOpen ||
      installAgent !== "workbuddy" ||
      workbuddyStatus?.state !== "authorizing" ||
      !workbuddyStatus?.callback_listening
    )
      return;
    let stopped = false;
    let pending = false;
    const timer = setInterval(async () => {
      if (pending || workbuddyRequest.current) return;
      pending = true;
      try {
        const view = await call<WorkBuddyStatusView>("setup_workbuddy", {
          action: "status",
        });
        if (stopped || !view) return;
        setWorkbuddyStatus(view);
        if (view.state !== "authorizing") {
          setSetupMessage(
            view.state === "authorized"
              ? "WorkBuddy OAuth 2.1 授权已完成，可点击「检测连通性」核对本地助理在线状态。"
              : view.message,
          );
          void refreshSetupOverview(true);
        }
      } catch {
        if (!stopped) setWorkbuddyError("读取 WorkBuddy 授权状态失败，请重试。");
      } finally {
        pending = false;
      }
    }, 1500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [
    isOpen,
    installAgent,
    workbuddyStatus?.state,
    workbuddyStatus?.callback_listening,
  ]);

  async function runDoubaoAction(
    action: "login" | "check" | "cancel" | "logout",
  ) {
    if (doubaoRequest.current) return;
    doubaoRequest.current = true;
    setDoubaoBusy(true);
    setDoubaoError("");
    setSetupMessage("");
    try {
      const view = await call<DoubaoAccessView>("team_doubao", { action });
      setDoubaoAuth(view);
      if (action === "check") setSetupMessage(view.message || "豆包连接状态检测完成。");
      else if (action === "logout") setSetupMessage("已清除本机保存的豆包登录态。");
      else if (action === "cancel") setSetupMessage("已取消本次豆包登录。");
      if (installAgent !== "doubao") {
        try {
          const report = await call<SetupReport>("setup_check", {
            agent: installAgent,
            optional_skills: optionalSkills,
          });
          setSetupReport(report);
          setDoubaoAuth(report.doubao_auth ?? view);
          setNotifyCatalog(report.optional_skills ?? []);
        } catch {
          /* 仅刷新检查失败不覆盖已取得的登录态结果 */
        }
      }
      if (action !== "login") void refreshSetupOverview(true);
    } catch (e) {
      setDoubaoError((e as Error).message);
    } finally {
      doubaoRequest.current = false;
      setDoubaoBusy(false);
    }
  }

  async function installDoubaoSkillToAgent(targetAgent: string) {
    if (doubaoDistributing) return;
    setDoubaoDistributing(targetAgent);
    setDoubaoError("");
    setSetupMessage("");
    try {
      const existing =
        setupOverview?.agents?.find((a) => a.agent === targetAgent)
          ?.installed_optional_skills ?? [];
      const nextSkills = existing.includes("doubao-notify")
        ? existing
        : [...existing, "doubao-notify"];
      const report = await call<SetupReport>("setup_install", {
        agent: targetAgent,
        optional_skills: nextSkills,
      });
      const skillItem = report.items?.find((i) => i.key === "doubao-notify");
      if (report.overall === "unavailable") {
        setDoubaoError(
          `${agentName(targetAgent)} 环境暂不可用，请切换到「${agentName(targetAgent)}」页签查看详情。`,
        );
      } else if (
        skillItem &&
        ["conflict", "unavailable", "missing"].includes(skillItem.status)
      ) {
        setDoubaoError(
          skillItem.message ||
            `${agentName(targetAgent)} 的 doubao-notify 安装未完成，请切换到对应页签查看详情。`,
        );
      } else {
        recordLocalSkillInstall(targetAgent, report, "doubao-notify");
        setSetupMessage(`已为 ${agentName(targetAgent)} 安装 doubao-notify 接力 Skill。`);
      }
      void refreshSetupOverview(false);
    } catch (e) {
      setDoubaoError((e as Error).message);
    } finally {
      setDoubaoDistributing(null);
    }
  }

  async function updateDoubaoMode(patch: DoubaoModePatch) {
    if (doubaoModeBusy) return;
    setDoubaoModeBusy(true);
    setDoubaoError("");
    setInstallError("");
    setSetupMessage("");
    try {
      const next = await call<DoubaoModeConfig>("setup_doubao_mode", patch);
      if (next && (next.mode === "web" || next.mode === "cli")) {
        setDoubaoModeConfig(next);
        if (patch.mode !== undefined) {
          optionalTouched.current = false;
          autoRecommendedWithOverview.current = false;
          setOptionalSkills([]);
          setSetupReport(null);
          setSetupMessage(
            next.mode === "cli"
              ? "已切换为「豆包 · 本地 CLI 模式」，原网页版登录态已保留。"
              : "已切换为「豆包 · 云端网页模式」，原本地 CLI 登录态已保留。",
          );
        } else {
          setSetupMessage("已保存豆包 CLI 默认配置。");
        }
      }
      void refreshSetupOverview(true);
    } catch (e) {
      setDoubaoError((e as Error).message);
    } finally {
      setDoubaoModeBusy(false);
    }
  }

  async function launchDoubaoCliLogin() {
    setDoubaoBusy(true);
    setDoubaoError("");
    setSetupMessage("");
    try {
      const res = await call<SetupDoubaoCliLoginResult>(
        "setup_doubao_cli_login",
        {},
      );
      if (res?.message) {
        if (res.launched) setSetupMessage(res.message);
        else setDoubaoError(res.message);
      }
    } catch (e) {
      setDoubaoError((e as Error).message);
    } finally {
      setDoubaoBusy(false);
    }
  }

  function updateWorkBuddyDraft(
    patch: Partial<{
      client_id: string;
      client_secret: string;
      redirect_uri: string;
      api_base_url: string;
      callback_input: string;
    }>,
  ) {
    setWorkbuddyError("");
    setWorkbuddyDraft((prev) => ({ ...prev, ...patch }));
  }

  async function saveWorkBuddyConfig(input?: WorkBuddyConfigInput) {
    if (workbuddyRequest.current) return;
    workbuddyRequest.current = true;
    setWorkbuddyBusy(true);
    setWorkbuddyError("");
    setSetupMessage("");
    try {
      const payload = input ?? {
        client_id: workbuddyDraft.client_id,
        client_secret: workbuddyDraft.client_secret,
        redirect_uri: workbuddyDraft.redirect_uri,
        api_base_url: workbuddyDraft.api_base_url,
      };
      const view = await call<WorkBuddyStatusView>("setup_workbuddy", {
        action: "save_config",
        ...payload,
      });
      setWorkbuddyStatus(view);
      setWorkbuddyDraft((prev) => ({
        ...prev,
        client_id: view.config?.client_id ?? prev.client_id,
        client_secret: "",
        redirect_uri: view.config?.redirect_uri ?? prev.redirect_uri,
        api_base_url: view.config?.api_base_url ?? prev.api_base_url,
      }));
      setSetupMessage("已保存 WorkBuddy 开放平台应用凭据（密钥仅存于本机 0600 私有文件）。");
      void refreshSetupOverview(true);
    } catch (e) {
      setWorkbuddyError((e as Error).message);
    } finally {
      workbuddyRequest.current = false;
      setWorkbuddyBusy(false);
    }
  }

  async function resetWorkBuddyConfig() {
    if (workbuddyRequest.current) return;
    workbuddyRequest.current = true;
    setWorkbuddyBusy(true);
    setWorkbuddyError("");
    setSetupMessage("");
    try {
      const view = await call<WorkBuddyStatusView>("setup_workbuddy", {
        action: "reset_config",
      });
      setWorkbuddyStatus(view);
      setWorkbuddyDraft({
        client_id: "",
        client_secret: "",
        redirect_uri: "http://127.0.0.1:18765/workbuddy/callback",
        api_base_url: "https://open.workbuddy.cn",
        callback_input: "",
      });
      setSetupMessage("已重置 WorkBuddy 开放平台应用配置与 OAuth 令牌。");
      void refreshSetupOverview(true);
    } catch (e) {
      setWorkbuddyError((e as Error).message);
    } finally {
      workbuddyRequest.current = false;
      setWorkbuddyBusy(false);
    }
  }

  async function setWorkBuddyMode(mode: WorkBuddyMode) {
    if (workbuddyRequest.current) return;
    workbuddyRequest.current = true;
    setWorkbuddyBusy(true);
    setWorkbuddyError("");
    setSetupMessage("");
    try {
      const view = await call<WorkBuddyStatusView>("setup_workbuddy", {
        action: "set_mode",
        mode,
      });
      setWorkbuddyStatus(view);
      setSetupMessage(
        mode === "remote-channel"
          ? "已切换为「复用远程通道」，原开放平台配置已保留。"
          : "已切换为「手动配置开放平台 API」，原远程通道设置不受影响。",
      );
      void refreshSetupOverview(true);
    } catch (e) {
      setWorkbuddyError((e as Error).message);
    } finally {
      workbuddyRequest.current = false;
      setWorkbuddyBusy(false);
    }
  }

  async function discoverWorkBuddy() {
    if (workbuddyRequest.current) return;
    workbuddyRequest.current = true;
    setWorkbuddyBusy(true);
    setWorkbuddyError("");
    setSetupMessage("");
    try {
      const view = await call<WorkBuddyStatusView>("setup_workbuddy", {
        action: "discover",
      });
      setWorkbuddyStatus(view);
      setSetupMessage(view.message || "WorkBuddy 远程通道检测完成。");
      void refreshSetupOverview(true);
    } catch (e) {
      setWorkbuddyError((e as Error).message);
    } finally {
      workbuddyRequest.current = false;
      setWorkbuddyBusy(false);
    }
  }

  async function testWorkBuddyConnection() {
    if (workbuddyRequest.current) return;
    workbuddyRequest.current = true;
    setWorkbuddyTesting(true);
    setWorkbuddyError("");
    setSetupMessage("");
    try {
      const view = await call<WorkBuddyStatusView>("setup_workbuddy", {
        action: "test_connection",
      });
      setWorkbuddyStatus(view);
      const test = view.last_test;
      if (test) {
        if (test.ok) setSetupMessage(test.message);
        else setWorkbuddyError(test.message);
      } else {
        setSetupMessage(view.message || "WorkBuddy 连通测试完成。");
      }
      void refreshSetupOverview(true);
    } catch (e) {
      setWorkbuddyError((e as Error).message);
    } finally {
      workbuddyRequest.current = false;
      setWorkbuddyTesting(false);
    }
  }

  async function runWorkBuddyAction(
    action: "auth_start" | "auth_cancel" | "check" | "disconnect",
  ) {
    if (workbuddyRequest.current) return;
    workbuddyRequest.current = true;
    setWorkbuddyBusy(true);
    setWorkbuddyError("");
    setSetupMessage("");
    try {
      const view = await call<WorkBuddyStatusView>("setup_workbuddy", { action });
      setWorkbuddyStatus(view);
      if (action === "auth_start") {
        setSetupMessage(
          view.callback_listening
            ? "已生成 OAuth 2.1 授权链接并启动本机回环回调，请点击「打开授权页」完成授权。"
            : "已生成 OAuth 2.1 授权链接，完成浏览器授权后请粘贴回调 URL 或授权码。",
        );
      } else if (action === "auth_cancel") {
        setSetupMessage("已取消本次 WorkBuddy OAuth 授权。");
      } else if (action === "check") {
        setSetupMessage(view.message || "WorkBuddy 连通性检测完成。");
      } else if (action === "disconnect") {
        setSetupMessage("已断开 WorkBuddy OAuth 授权（应用凭据保留）。");
      }
      if (action !== "auth_start") void refreshSetupOverview(true);
    } catch (e) {
      setWorkbuddyError((e as Error).message);
    } finally {
      workbuddyRequest.current = false;
      setWorkbuddyBusy(false);
    }
  }

  async function completeWorkBuddyAuth(callbackInput?: string) {
    if (workbuddyRequest.current) return;
    workbuddyRequest.current = true;
    setWorkbuddyBusy(true);
    setWorkbuddyError("");
    setSetupMessage("");
    try {
      const raw = callbackInput ?? workbuddyDraft.callback_input;
      const view = await call<WorkBuddyStatusView>("setup_workbuddy", {
        action: "auth_complete",
        callback_input: raw,
      });
      setWorkbuddyStatus(view);
      setWorkbuddyDraft((prev) => ({ ...prev, callback_input: "" }));
      setSetupMessage("已完成 WorkBuddy OAuth 2.1 令牌换取并安全保存，可点击「检测连通性」。");
      void refreshSetupOverview(true);
    } catch (e) {
      setWorkbuddyError((e as Error).message);
    } finally {
      workbuddyRequest.current = false;
      setWorkbuddyBusy(false);
    }
  }

  async function installWorkBuddySkillToAgent(targetAgent: string) {
    if (workbuddyDistributing) return;
    setWorkbuddyDistributing(targetAgent);
    setWorkbuddyError("");
    setSetupMessage("");
    try {
      const existing =
        setupOverview?.agents?.find((a) => a.agent === targetAgent)
          ?.installed_optional_skills ?? [];
      const nextSkills = existing.includes("workbuddy-notify")
        ? existing
        : [...existing, "workbuddy-notify"];
      const report = await call<SetupReport>("setup_install", {
        agent: targetAgent,
        optional_skills: nextSkills,
      });
      const skillItem = report.items?.find((i) => i.key === "workbuddy-notify");
      if (report.overall === "unavailable") {
        setWorkbuddyError(
          `${agentName(targetAgent)} 环境暂不可用，请切换到「${agentName(targetAgent)}」页签查看详情。`,
        );
      } else if (
        skillItem &&
        ["conflict", "unavailable", "missing"].includes(skillItem.status)
      ) {
        setWorkbuddyError(
          skillItem.message ||
            `${agentName(targetAgent)} 的 workbuddy-notify 安装未完成，请切换到对应页签查看详情。`,
        );
      } else {
        recordLocalSkillInstall(targetAgent, report, "workbuddy-notify");
        setSetupMessage(
          `已为 ${agentName(targetAgent)} 安装 workbuddy-notify 接力 Skill。`,
        );
      }
      void refreshSetupOverview(false);
    } catch (e) {
      setWorkbuddyError((e as Error).message);
    } finally {
      setWorkbuddyDistributing(null);
    }
  }

  async function runSetup(
    endpoint: "setup_check" | "setup_install" | "setup_uninstall",
  ) {
    if (installAgent === "doubao" && activeDoubaoMode === "web") {
      await runDoubaoAction(endpoint === "setup_check" ? "check" : "login");
      return;
    }
    if (cliOpen && endpoint === "setup_check" && cliProgress?.stage === "failed") {
      void watchCliInstall(false, ++cliRequest.current);
    }
    setInstallBusy(true);
    setInstallError("");
    setSetupMessage("");
    try {
      const applySandbox =
        endpoint === "setup_install" &&
        installAgent === "agy" &&
        enableAgySandbox &&
        setupReport?.agy_sandbox?.status === "missing";
      const selectedForRequest =
        installAgent === "workbuddy"
          ? optionalSkills.filter((name) => name !== "workbuddy-notify")
          : optionalSkills;
      const report = await call<SetupReport>(endpoint, {
        agent: installAgent,
        optional_skills: selectedForRequest,
        ...(applySandbox
          ? {
              enable_agy_sandbox: true,
              agy_sandbox_revision: setupReport?.agy_sandbox?.revision,
            }
          : {}),
      });
      if (endpoint === "setup_install") setEnableAgySandbox(false);
      setSetupReport(report);
      if (report.doubao_auth) setDoubaoAuth(report.doubao_auth);
      if (report.workbuddy_auth && installAgent === "workbuddy") {
        setWorkbuddyStatus((prev) => prev ?? report.workbuddy_auth!);
      }
      setNotifyCatalog(report.optional_skills ?? []);
      if (endpoint === "setup_install") {
        recordLocalSkillInstall(installAgent, report);
      }
      const changed = report.items.filter(
        (i) => i.action && i.action !== "skipped" && i.action !== "none",
      ).length;
      const pendingItems = report.items.filter((i) => i.status !== "ok");
      const onlyGrokLoginPending =
        installAgent === "grok" &&
        report.overall === "needs_action" &&
        pendingItems.length > 0 &&
        pendingItems.every(
          (i) =>
            i.key === "grok_auth" &&
            (i.status === "missing" || i.status === "outdated"),
        );
      const onlyWorkBuddyChannelPending =
        installAgent === "workbuddy" &&
        report.overall === "needs_action" &&
        pendingItems.length > 0 &&
        pendingItems.every((i) => i.key === "workbuddy_auth");
      if (endpoint === "setup_check") setSetupMessage("检查完成。");
      else if (endpoint === "setup_uninstall")
        setSetupMessage("已卸载 channel 配置，通知 Skill 保留。");
      else if (onlyGrokLoginPending) {
        const expired = pendingItems.some((i) => i.status === "outdated");
        setSetupMessage(
          `${changed > 0 ? `安装完成，本次处理 ${changed} 项；` : "前置 Skill 与配置已就绪；"}Grok ${expired ? "登录凭证已过期" : "尚未登录"}，请先在终端运行 grok login（或设置 XAI_API_KEY），完成后点击「检查安装状态」。`,
        );
      } else if (onlyWorkBuddyChannelPending) {
        setSetupMessage(
          `${changed > 0 ? `WorkBuddy 本地技能已安装/修复（处理 ${changed} 项）；` : "WorkBuddy 本地技能已就绪；"}如需其他 Agent 主动联系 WorkBuddy，请完成上方通道连接检测或授权。`,
        );
      } else if (
        report.overall === "needs_action" ||
        report.overall === "unavailable" ||
        pendingItems.length > 0
      )
        setInstallError(
          `${changed > 0 ? `本次已处理 ${changed} 项，但` : ""}仍有安装项未就绪，请查看下方待处理项或展开安装详情。`,
        );
      else
        setSetupMessage(
          changed > 0
            ? `安装完成，本次处理 ${changed} 项。`
            : "无需改动，所有项已就绪。",
        );
      if (endpoint === "setup_install") void refreshSetupOverview(false);
      else if (endpoint === "setup_uninstall") void refreshSetupOverview(true);
    } catch (e) {
      setInstallError((e as Error).message);
    } finally {
      setInstallBusy(false);
    }
  }

  async function startProbe() {
    setInstallError("");
    try {
      setProbe(await call<ProbeState>("setup_probe_start"));
    } catch (e) {
      setInstallError((e as Error).message);
    }
  }

  function changeAgent(value: string) {
    optionalTouched.current = false;
    autoRecommendedWithOverview.current = false;
    setEnableAgySandbox(false);
    setInstallAgent(value);
    setNotifyCatalog([]);
    setOptionalSkills([]);
    setSetupReport(null);
    setDoubaoError("");
    setWorkbuddyError("");
    setInstallError("");
    setSetupMessage("");
  }

  function toggleOptionalSkill(name: string, checked: boolean) {
    optionalTouched.current = true;
    autoRecommendedWithOverview.current = true;
    if (name === "agy-notify") setEnableAgySandbox(false);
    setOptionalSkills((list) =>
      checked
        ? list.includes(name)
          ? list
          : [...list, name]
        : list.filter((item) => item !== name),
    );
    setSetupReport(null);
    setSetupMessage("");
  }

  return {
    installAgent,
    notifyCatalog,
    enableAgySandbox,
    setEnableAgySandbox,
    optionalSkills,
    installBusy,
    setupReport,
    setupOverview,
    recentInstalledSkills,
    setSetupOverview,
    setupSyncBusy,
    probe,
    doubaoAuth,
    doubaoModeConfig,
    doubaoModeBusy,
    doubaoBusy,
    doubaoError,
    doubaoDistributing,
    workbuddyStatus,
    workbuddyDraft,
    workbuddyBusy,
    workbuddyTesting,
    workbuddyError,
    workbuddyDistributing,
    installError,
    setupMessage,
    openInstallDrawer,
    refreshSetupOverview,
    syncAllSetup,
    dismissSetupBanner,
    runSetup,
    runDoubaoAction,
    updateDoubaoMode,
    cliProgress,
    installDoubaoCli,
    launchDoubaoCliLogin,
    installDoubaoSkillToAgent,
    setWorkBuddyMode,
    discoverWorkBuddy,
    testWorkBuddyConnection,
    updateWorkBuddyDraft,
    saveWorkBuddyConfig,
    resetWorkBuddyConfig,
    runWorkBuddyAction,
    completeWorkBuddyAuth,
    installWorkBuddySkillToAgent,
    startProbe,
    changeAgent,
    toggleOptionalSkill,
  };
}

export function renderSetupBanner(
  setupOverview: SetupOverview,
  actions: {
    busy: boolean;
    setupSyncBusy: boolean;
    onSyncAll: () => void;
    onOpenInstall: () => void;
    onRefreshOverview: () => void;
    onDismiss: () => void;
  },
) {
  const configured = (setupOverview.agents ?? []).filter((a) => a.configured);
  const doubao = setupOverview.doubao;
  const showDoubaoLine = Boolean(
    doubao && (doubao.configured || doubao.auth.state === "expired"),
  );
  const workbuddy = setupOverview.workbuddy;
  const showWorkBuddyLine = Boolean(
    workbuddy && (workbuddy.configured || workbuddy.state === "expired"),
  );
  const versionLabel =
    setupOverview.previous_version &&
    setupOverview.previous_version !== setupOverview.plugin_version
      ? `v${setupOverview.previous_version} → v${setupOverview.plugin_version}`
      : `v${setupOverview.plugin_version}`;
  const title = setupOverview.needs_attention
    ? `Conch 海螺配置需要更新或核对（${versionLabel}）`
    : setupOverview.first_time
      ? `欢迎使用海螺 ${versionLabel}`
      : setupOverview.auto_synced_count > 0
        ? `插件已更新（${versionLabel}），启动时已自动同步 ${setupOverview.auto_synced_count} 项前置配置`
        : `插件已更新（${versionLabel}），全部已接入项校验通过`;
  const nextSteps: string[] = [];
  for (const a of configured) {
    for (const step of a.next_steps ?? []) {
      if (!nextSteps.includes(step)) nextSteps.push(step);
    }
  }
  return h(
    "section",
    {
      className: `setup-banner${setupOverview.needs_attention ? " attention" : ""}`,
      "data-dsh-part": "setup-banner",
    },
    h("strong", null, title),
    setupOverview.first_time
      ? h(
          "p",
          { className: "muted small" },
          "尚未检测到已接入的外部 Agent。如需订阅进度、接收主动通知或跨 Agent 接力，请前往「Conch 海螺 → 配置」按需安装 Claude、Codex、Antigravity、Hermes、Grok 或豆包。",
        )
      : h(
          "ul",
          { className: "small" },
          ...configured.map((a) => {
            const { parts, tone } = summarizeSetupAgent(a);
            return h(
              "li",
              { key: a.agent, className: tone },
              `${agentName(a.agent)}：${parts.join("；")}`,
            );
          }),
          showDoubaoLine &&
            h(
              "li",
              {
                key: "doubao",
                className: doubao!.auth.state === "expired" ? "warn" : "muted",
              },
              doubao!.mode === "cli"
                ? `豆包（本地 CLI）：${doubao!.auth.state === "expired" ? "CLI 登录已失效，请运行 doubao login 重新扫码" : doubao!.auth.state === "connected" ? "CLI 已连接" : "CLI 未就绪"}`
                : `豆包：${doubao!.auth.state === "expired" ? "登录已失效，请重新登录" : doubao!.auth.state === "connected" ? "已连接" : "登录态已保存"}`,
            ),
          showWorkBuddyLine &&
            h(
              "li",
              {
                key: "workbuddy",
                className: workbuddy!.state === "expired" ? "warn" : "muted",
              },
              workbuddy!.mode === "remote-channel"
                ? `WorkBuddy（远程通道）：${workbuddy!.configured ? "飞书通道已就绪" : workbuddy!.message}`
                : `WorkBuddy：${workbuddy!.state === "expired" ? "OAuth 令牌已过期，请重新授权" : workbuddy!.online === true ? "本地助理在线" : "OAuth 已授权"}`,
            ),
        ),
    nextSteps.length > 0 &&
      h(
        "div",
        { className: "muted small" },
        nextSteps.map((step, i) => h("p", { key: i }, `提示：${step}`)),
      ),
    h(
      "div",
      { className: "row" },
      setupOverview.needs_attention &&
        h(
          "button",
          {
            className: "primary",
            disabled: actions.setupSyncBusy || actions.busy,
            onClick: actions.onSyncAll,
          },
          actions.setupSyncBusy ? "正在同步…" : "一键修复全部已接入项",
        ),
      h(
        "button",
        {
          className: setupOverview.first_time ? "primary" : undefined,
          disabled: actions.setupSyncBusy || actions.busy,
          onClick: actions.onOpenInstall,
        },
        setupOverview.first_time ? "立即前往配置" : "打开 Conch 海螺 → 配置",
      ),
      !setupOverview.first_time &&
        h(
          "button",
          {
            disabled: actions.setupSyncBusy || actions.busy,
            onClick: actions.onRefreshOverview,
          },
          "重新检查",
        ),
      !setupOverview.needs_attention &&
        h(
          "button",
          {
            disabled: actions.setupSyncBusy,
            onClick: actions.onDismiss,
          },
          setupOverview.first_time ? "暂不提示" : "知道了",
        ),
    ),
  );
}
