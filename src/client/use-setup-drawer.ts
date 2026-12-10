import { createElement as h, useEffect, useRef, useState } from "react";
import { agentName } from "./format.js";
import { SETUP_OVERVIEW_EVENT } from "./notifications.js";
import {
  pickPreferredInstallAgent,
  summarizeSetupAgent,
  type NotifySkillEntry,
  type ProbeState,
  type RelayCall,
  type SetupOverview,
  type SetupReport,
} from "./types.js";

function emitSetupUpdated() {
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function" &&
    typeof Event === "function"
  ) {
    window.dispatchEvent(new Event(SETUP_OVERVIEW_EVENT));
  }
}

export function useSetupDrawer({
  call,
  drawer,
  setDrawer,
  setError,
  setNotice,
}: {
  call: RelayCall;
  drawer: string;
  setDrawer: (value: string) => void;
  setError: (value: string) => void;
  setNotice: (value: string) => void;
}) {
  const [installAgent, setInstallAgent] = useState("claude");
  const [notifyCatalog, setNotifyCatalog] = useState<NotifySkillEntry[]>([]);
  const [enableAgySandbox, setEnableAgySandbox] = useState(false);
  const [optionalSkills, setOptionalSkills] = useState<string[]>([]);
  const optionalTouched = useRef(false);
  const [installBusy, setInstallBusy] = useState(false);
  const [setupReport, setSetupReport] = useState<SetupReport | null>(null);
  const [setupOverview, setSetupOverview] = useState<SetupOverview | null>(null);
  const [setupSyncBusy, setSetupSyncBusy] = useState(false);
  const [probe, setProbe] = useState<ProbeState | null>(null);
  const [installError, setInstallError] = useState("");
  const [setupMessage, setSetupMessage] = useState("");

  async function refreshSetupOverview(refresh = false) {
    try {
      const value = await call<SetupOverview>("setup_overview", { refresh });
      setSetupOverview(value);
      emitSetupUpdated();
    } catch {
      /* 不阻塞主面板操作 */
    }
  }

  function openInstallDrawer(preferredAgent?: string) {
    optionalTouched.current = false;
    setEnableAgySandbox(false);
    setInstallAgent(pickPreferredInstallAgent(setupOverview, preferredAgent));
    setOptionalSkills([]);
    setInstallError("");
    setSetupMessage("");
    setSetupReport(null);
    setProbe(null);
    setDrawer("install");
  }

  async function syncAllSetup() {
    setSetupSyncBusy(true);
    setError("");
    try {
      const value = await call<SetupOverview>("setup_sync", {});
      setSetupOverview(value);
      emitSetupUpdated();
      const updated = (value?.agents ?? []).reduce(
        (sum, a) => sum + (a.updated_items?.length ?? 0),
        0,
      );
      setNotice(
        value?.needs_attention
          ? `已处理 ${updated} 项，仍有冲突或未就绪项，请点击「打开前置安装接入」查看详情。`
          : updated > 0
            ? `已一键同步 ${updated} 项前置接入配置。`
            : "所有已接入 Agent 的前置配置均已是最新。",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSetupSyncBusy(false);
    }
  }

  async function dismissSetupBanner() {
    setSetupSyncBusy(true);
    try {
      const value = await call<SetupOverview>("setup_dismiss_notice", {});
      setSetupOverview(value);
      emitSetupUpdated();
    } catch {
      /* 静默 */
    } finally {
      setSetupSyncBusy(false);
    }
  }

  useEffect(() => {
    if (drawer !== "install") return;
    let live = true;
    setInstallError("");
    setSetupMessage("");
    setSetupReport(null);
    void call<SetupReport>("setup_check", {
      agent: installAgent,
      optional_skills: optionalSkills,
    })
      .then((value) => {
        if (!live) return;
        const installed = Array.isArray(value.installed_optional_skills)
          ? value.installed_optional_skills
          : [];
        if (
          !optionalTouched.current &&
          installed.length > 0 &&
          installed.some((name) => !optionalSkills.includes(name))
        ) {
          optionalTouched.current = true;
          setOptionalSkills(installed);
          return;
        }
        setSetupReport(value);
        setNotifyCatalog(value.optional_skills ?? []);
      })
      .catch((e) => {
        if (live) setInstallError((e as Error).message);
      });
    return () => {
      live = false;
    };
  }, [drawer, installAgent, optionalSkills]);

  // 连通测试进行中时每 2 秒刷新一次结果。
  useEffect(() => {
    if (drawer !== "install" || probe?.status !== "waiting") return;
    const timer = setInterval(() => {
      void call<ProbeState>("setup_probe_status").then(setProbe).catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [drawer, probe?.status]);

  async function runSetup(
    endpoint: "setup_check" | "setup_install" | "setup_uninstall",
  ) {
    setInstallBusy(true);
    setInstallError("");
    setSetupMessage("");
    try {
      const applySandbox =
        endpoint === "setup_install" &&
        enableAgySandbox &&
        setupReport?.agy_sandbox?.status === "missing";
      const report = await call<SetupReport>(endpoint, {
        agent: installAgent,
        optional_skills: optionalSkills,
        ...(applySandbox
          ? {
              enable_agy_sandbox: true,
              agy_sandbox_revision: setupReport?.agy_sandbox?.revision,
            }
          : {}),
      });
      if (endpoint === "setup_install") setEnableAgySandbox(false);
      setSetupReport(report);
      setNotifyCatalog(report.optional_skills ?? []);
      const changed = report.items.filter(
        (i) => i.action && i.action !== "skipped" && i.action !== "none",
      ).length;
      if (endpoint === "setup_check") setSetupMessage("检查完成。");
      else if (endpoint === "setup_uninstall")
        setSetupMessage("已卸载 channel 配置，通知 Skill 保留。");
      else if (
        report.overall === "needs_action" ||
        report.overall === "unavailable" ||
        report.items.some((i) => i.status !== "ok")
      )
        setInstallError(
          `${changed > 0 ? `本次已处理 ${changed} 项，但` : ""}仍有安装项未就绪，请展开安装详情查看原因。`,
        );
      else
        setSetupMessage(
          changed > 0
            ? `安装完成，本次处理 ${changed} 项。`
            : "无需改动，所有项已就绪。",
        );
      if (endpoint !== "setup_check") void refreshSetupOverview(true);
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
    setEnableAgySandbox(false);
    setInstallAgent(value);
    setOptionalSkills([]);
    setSetupReport(null);
    setInstallError("");
    setSetupMessage("");
  }

  function toggleOptionalSkill(name: string, checked: boolean) {
    optionalTouched.current = true;
    if (name === "agy-notify") setEnableAgySandbox(false);
    setOptionalSkills((list) =>
      checked ? [...list, name] : list.filter((item) => item !== name),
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
    setSetupOverview,
    setupSyncBusy,
    probe,
    installError,
    setupMessage,
    openInstallDrawer,
    refreshSetupOverview,
    syncAllSetup,
    dismissSetupBanner,
    runSetup,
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
  const versionLabel =
    setupOverview.previous_version &&
    setupOverview.previous_version !== setupOverview.plugin_version
      ? `v${setupOverview.previous_version} → v${setupOverview.plugin_version}`
      : `v${setupOverview.plugin_version}`;
  const title = setupOverview.needs_attention
    ? `前置接入需要更新或核对（${versionLabel}）`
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
          "尚未检测到已接入的外部 Agent。如需订阅进度、接收主动通知或跨 Agent 接力，请点击下方按钮按需安装 Claude、Codex、Antigravity 或 Hermes 前置接入。",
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
        setupOverview.first_time ? "立即配置前置接入" : "打开前置安装接入",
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
