import { createElement as h, useEffect, useRef, useState } from "react";
import { panelCss } from "./styles.js";
import {
  renderGeneralSettingsPane,
  snapshotToDraft,
  type AliasAgentDraft,
  type AliasSnapshotView,
  type CleanupSettingsView,
} from "./aliases-pane.js";
import type { Rpc } from "./format.js";

interface SettingsSectionProps {
  rpc: Rpc;
}

export function ConchSettingsSection({ rpc }: SettingsSectionProps) {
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
  const aliasDirty = useRef(false);
  const cleanupDirty = useRef(false);

  const call = async <T,>(
    endpoint: string,
    payload: Record<string, unknown> = {},
  ) => {
    const response = await rpc.call("/api", `agent-relay/${endpoint}`, payload);
    if (!response.ok) {
      throw Object.assign(
        Error(response.error?.message ?? "操作失败"),
        response.error,
      );
    }
    return response.value as T;
  };

  useEffect(() => {
    let live = true;
    void Promise.all([
      call<AliasSnapshotView>("agent_aliases", {}),
      call<CleanupSettingsView>("cleanup_settings", {}),
    ])
      .then(([aliases, cleanup]) => {
        if (!live) return;
        setSnapshot(aliases);
        setDraft(snapshotToDraft(aliases));
        setCleanupSettings(cleanup);
        setSavedCleanupSettings(cleanup);
        setAliasError("");
        setCleanupError("");
      })
      .catch((error) => {
        if (live) setAliasError((error as Error).message);
      })
      .finally(() => {
        if (!live) return;
        setAliasLoading(false);
        setCleanupLoading(false);
      });
    return () => {
      live = false;
    };
  }, []);

  async function saveAliases(agents?: AliasSnapshotView["agents"]) {
    setAliasSaving(true);
    setAliasError("");
    setAliasMessage("");
    try {
      const saved = await call<AliasSnapshotView>(
        "agent_aliases_save",
        agents ? { agents } : { reset: true },
      );
      aliasDirty.current = false;
      setEditingAliases(null);
      setSnapshot(saved);
      setDraft(snapshotToDraft(saved));
      setAliasMessage(
        agents ? "已保存昵称配置并同步规则。" : "已恢复默认六方昵称并同步规则。",
      );
    } catch (error) {
      setAliasError((error as Error).message);
    } finally {
      setAliasSaving(false);
    }
  }

  async function cleanupOld() {
    setBusy(true);
    setCleanupError("");
    setCleanupMessage("");
    try {
      const result = await call<{
        subscriptions: number;
        notifications: number;
        messages: number;
      }>("cleanup_subscriptions", {});
      setCleanupMessage(
        `已清理订阅 ${result.subscriptions} 条、通知 ${result.notifications} 条、消息 ${result.messages} 条。`,
      );
    } catch (error) {
      setCleanupError((error as Error).message);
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
      cleanupDirty.current = false;
      setCleanupSettings(saved);
      setSavedCleanupSettings(saved);
      setCleanupMessage("清理设置已保存。现有记录不会立即删除。");
    } catch (error) {
      setCleanupError((error as Error).message);
    } finally {
      setCleanupSaving(false);
    }
  }

  const pane = renderGeneralSettingsPane({
    snapshot,
    draft,
    editingAliases,
    onEditAliases: setEditingAliases,
    loading: aliasLoading,
    saving: aliasSaving,
    error: aliasError,
    message: aliasMessage,
    busy,
    onChangeDraft: (id, patch) => {
      aliasDirty.current = true;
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
    cleanupDirty: cleanupDirty.current,
    cleanupError,
    cleanupMessage,
    onChangeCleanupSettings: (patch) => {
      cleanupDirty.current = true;
      setCleanupError("");
      setCleanupMessage("");
      setCleanupSettings((previous) =>
        previous ? { ...previous, ...patch } : previous,
      );
    },
    onSaveCleanupSettings: () => void saveCleanupSettings(),
  });

  return h(
    "div",
    { className: "ar conch-settings-page", "data-dsh-part": "conch-settings" },
    h("style", null, panelCss),
    pane,
  );
}
