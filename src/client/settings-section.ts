import { createElement as h, useEffect, useState } from "react";
import { panelCss } from "./styles.js";
import {
  CLEANUP_RETENTION_OPTIONS,
  hasCleanupChanges,
  prepareAliases,
  renderGeneralSettingsPane,
  snapshotToDraft,
  type AliasAgentDraft,
  type AliasSnapshotView,
  type CleanupSettingsView,
} from "./aliases-pane.js";
import type { RelayCall } from "./types.js";
import type { Rpc } from "./format.js";

interface SettingsSectionProps {
  rpc: Rpc;
}

interface SettingsPaneOptions {
  call: RelayCall;
  active: boolean;
  showProjectLinks?: boolean;
  panelBusy?: boolean;
  onCleaned?: () => void;
}

export function useConchSettingsPane({
  call, active, showProjectLinks = false, panelBusy = false, onCleaned,
}: SettingsPaneOptions) {
  const [snapshot, setSnapshot] = useState<AliasSnapshotView | null>(null);
  const [draft, setDraft] = useState<Record<string, AliasAgentDraft>>({});
  const [editingAliases, setEditingAliases] = useState<string | null>(null);
  const [aliasLoading, setAliasLoading] = useState(true);
  const [aliasSaving, setAliasSaving] = useState(false);
  const [aliasError, setAliasError] = useState("");
  const [aliasMessage, setAliasMessage] = useState("");
  const [cleanupSettings, setCleanupSettings] =
    useState<CleanupSettingsView | null>(null);
  const [savedCleanupSettings, setSavedCleanupSettings] =
    useState<CleanupSettingsView | null>(null);
  const [cleanupLoading, setCleanupLoading] = useState(true);
  const [cleanupSaving, setCleanupSaving] = useState(false);
  const [cleanupError, setCleanupError] = useState("");
  const [cleanupMessage, setCleanupMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const prepared = prepareAliases(draft, snapshot);

  async function readCleanupSettings() {
    const settings = await call<CleanupSettingsView>("cleanup_settings");
    if (
      typeof settings?.auto_cleanup !== "boolean" ||
      !CLEANUP_RETENTION_OPTIONS.includes(settings.relay_retention_days) ||
      !CLEANUP_RETENTION_OPTIONS.includes(settings.subscription_retention_days)
    ) {
      throw new Error("无法核对清理设置，请重新打开设置后再试。");
    }
    return settings;
  }

  // 切回面板时只重读没有本地改动的表单，两个区域互不阻塞。
  useEffect(() => {
    if (!active || prepared.dirty) return;
    let live = true;
    setAliasLoading(true);
    setAliasMessage("");
    setAliasError("");
    void call<AliasSnapshotView>("agent_aliases")
      .then((aliases) => {
        if (!live) return;
        if (!aliases?.agents) throw new Error("读取昵称配置失败");
        setSnapshot(aliases);
        setDraft(snapshotToDraft(aliases));
      })
      .catch((error) => {
        if (live) setAliasError((error as Error).message);
      })
      .finally(() => {
        if (live) setAliasLoading(false);
      });
    return () => { live = false; };
  }, [active]);

  useEffect(() => {
    if (!active || hasCleanupChanges(cleanupSettings, savedCleanupSettings)) return;
    let live = true;
    setCleanupLoading(true);
    setCleanupMessage("");
    setCleanupError("");
    void readCleanupSettings()
      .then((cleanup) => {
        if (!live) return;
        setCleanupSettings(cleanup);
        setSavedCleanupSettings(cleanup);
      })
      .catch((error) => {
        if (live) setCleanupError((error as Error).message);
      })
      .finally(() => {
        if (live) setCleanupLoading(false);
      });
    return () => {
      live = false;
    };
  }, [active]);

  async function saveAliases(agents?: AliasSnapshotView["agents"]) {
    setAliasSaving(true);
    setAliasError("");
    setAliasMessage("");
    try {
      const saved = await call<AliasSnapshotView>(
        "agent_aliases_save",
        agents ? { agents } : { reset: true },
      );
      setEditingAliases(null);
      setSnapshot(saved);
      setDraft(snapshotToDraft(saved));
      setAliasMessage(
        agents ? "已保存昵称配置并同步规则。" : "已恢复默认昵称并同步规则。",
      );
    } catch (error) {
      setAliasError((error as Error).message);
    } finally {
      setAliasSaving(false);
    }
  }

  // 另一入口保存后，更新未编辑的字段，保留本页尚未保存的草稿。
  function syncCleanupSettings(latest: CleanupSettingsView) {
    if (!savedCleanupSettings || !cleanupSettings) return;
    const draft = { ...latest };
    if (cleanupSettings.auto_cleanup !== savedCleanupSettings.auto_cleanup)
      draft.auto_cleanup = cleanupSettings.auto_cleanup;
    for (const field of ["subscription_retention_days", "relay_retention_days"] as const) {
      if (cleanupSettings[field] !== savedCleanupSettings[field]) draft[field] = cleanupSettings[field];
    }
    setSavedCleanupSettings(latest);
    setCleanupSettings(draft);
  }

  async function cleanupOld() {
    if (!savedCleanupSettings) return;
    setBusy(true);
    setCleanupError("");
    setCleanupMessage("");
    try {
      const latest = await readCleanupSettings();
      syncCleanupSettings(latest);
      const days = latest.subscription_retention_days;
      if (days !== savedCleanupSettings.subscription_retention_days) {
        setCleanupError(`订阅保留期已变为 ${days} 天，未清理任何记录。请重新确认。`);
        return;
      }
      if (!window.confirm(
        `删除创建满 ${days} 天且已结束或到期的订阅及其关联通知和普通消息？接力记录将保留。此操作不可恢复。`,
      )) return;
      const result = await call<{
        subscriptions: number;
        notifications: number;
        messages: number;
      }>("cleanup_subscriptions", { retention_days: days });
      onCleaned?.();
      setCleanupMessage(
        `已清理订阅 ${result.subscriptions} 条、通知 ${result.notifications} 条、消息 ${result.messages} 条。`,
      );
    } catch (error) {
      setCleanupError((error as Error).message);
      if ((error as { code?: string }).code === "retention_changed") {
        // 确认框打开期间发生变化。仅更新显示，不自动重试删除。
        await readCleanupSettings().then(syncCleanupSettings).catch(() => {
          setCleanupError("保留期已变更，未清理任何记录。请重新打开设置核对。");
        });
      }
    } finally {
      setBusy(false);
    }
  }

  async function saveCleanupSettings() {
    if (!cleanupSettings) return;
    setCleanupSaving(true);
    setCleanupError("");
    setCleanupMessage("");
    try {
      const saved = await call<CleanupSettingsView>("cleanup_settings_save", {
        auto_cleanup: cleanupSettings.auto_cleanup,
        relay_retention_days: cleanupSettings.relay_retention_days,
        subscription_retention_days: cleanupSettings.subscription_retention_days,
      });
      setCleanupSettings(saved);
      setSavedCleanupSettings(saved);
      setCleanupMessage("清理设置已保存，现有记录未删除。");
    } catch (error) {
      setCleanupError((error as Error).message);
    } finally {
      setCleanupSaving(false);
    }
  }

  return renderGeneralSettingsPane({
    showProjectLinks,
    prepared,
    snapshot,
    draft,
    editingAliases,
    onEditAliases: setEditingAliases,
    loading: aliasLoading,
    saving: aliasSaving,
    error: aliasError,
    message: aliasMessage,
    busy: busy || panelBusy,
    onChangeDraft: (id, patch) => {
      setAliasError("");
      setAliasMessage("");
      setDraft((previous) => ({
        ...previous,
        [id]: { ...previous[id], ...patch },
      }));
    },
    onSave: (agents) => void saveAliases(agents),
    onReset: () => void saveAliases(),
    onCleanupOld: () => void cleanupOld(),
    cleanupSettings,
    savedCleanupSettings,
    cleanupLoading,
    cleanupSaving,
    cleanupError,
    cleanupMessage,
    onChangeCleanupSettings: (patch) => {
      setCleanupError("");
      setCleanupMessage("");
      setCleanupSettings((previous) =>
        previous ? { ...previous, ...patch } : previous,
      );
    },
    onSaveCleanupSettings: () => void saveCleanupSettings(),
  });
}

export function ConchSettingsSection({ rpc }: SettingsSectionProps) {
  const call: RelayCall = async (endpoint, payload = {}) => {
    const response = await rpc.call("/api", `agent-relay/${endpoint}`, payload);
    if (!response.ok) {
      throw Object.assign(
        Error(response.error?.message ?? "操作失败"),
        response.error,
      );
    }
    return response.value;
  };

  const pane = useConchSettingsPane({ call, active: true, showProjectLinks: true });
  return h(
    "div",
    { className: "ar conch-settings-page", "data-dsh-part": "conch-settings" },
    h("style", null, panelCss),
    pane,
  );
}
