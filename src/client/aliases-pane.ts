import { createElement as h, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type MouseEvent } from "react";
import { agentMark, panelIcon } from "./panel-icons.js";
import { projectLinks } from "./project-links.js";
import {
  KNOWN_ALIAS_AGENTS,
  MAX_ALIASES_PER_AGENT as ALIAS_LIMIT,
  builtinAliasOwner,
  findAgentAliasConflicts,
  isUnsafeMarkdownAlias,
  normalizeKey as nameKey,
  type KnownAliasAgent,
} from "../agent-alias-rules.js";

export interface AliasAgentDraft {
  display_name: string;
  aliases: string[];
  pending: string;
}

export interface AliasConflictView {
  alias: string;
  agents: string[];
}

export interface AliasSnapshotView {
  format: 1;
  file: string | null;
  summary: string;
  conflicts: AliasConflictView[];
  agents: Record<string, { display_name: string; aliases: string[] }>;
}

export interface CleanupSettingsView {
  format: 1;
  file: string | null;
  auto_cleanup: boolean;
  relay_retention_days: number;
  subscription_retention_days: number;
}

const PREVIEW_COUNT = 3;
export const CLEANUP_RETENTION_OPTIONS = [7, 14, 30, 60, 90];

export function hasCleanupChanges(draft: CleanupSettingsView | null, saved: CleanupSettingsView | null) {
  return draft?.auto_cleanup !== saved?.auto_cleanup ||
    draft?.relay_retention_days !== saved?.relay_retention_days ||
    draft?.subscription_retention_days !== saved?.subscription_retention_days;
}

const AGENT_LABELS: Record<KnownAliasAgent, string> = {
  dsh: "DSH", agy: "Antigravity", claude: "Claude Code", codex: "Codex",
  hermes: "Hermes", grok: "Grok", doubao: "豆包", workbuddy: "WorkBuddy",
};
const ALIAS_ORDER = KNOWN_ALIAS_AGENTS.map((id) => ({ id, label: AGENT_LABELS[id] }));

export function snapshotToDraft(
  snapshot: AliasSnapshotView,
): Record<string, AliasAgentDraft> {
  const draft: Record<string, AliasAgentDraft> = {};
  for (const { id } of ALIAS_ORDER) {
    const entry = snapshot.agents?.[id];
    draft[id] = {
      display_name: entry?.display_name ?? AGENT_LABELS[id],
      aliases: entry?.aliases ?? [],
      pending: "",
    };
  }
  return draft;
}

const cleanName = (name: string) => name.replace(/\s+/g, " ").trim();

function mergeAliases(row: AliasAgentDraft, text: string) {
  const seen = new Set([nameKey(row.display_name)]);
  return [...row.aliases, ...text.split(/[,，、\r\n]+/)].map(cleanName).filter((name) => {
    const key = nameKey(name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function prepareAliases(
  draft: Record<string, AliasAgentDraft>,
  snapshot: AliasSnapshotView | null,
) {
  const agents: AliasSnapshotView["agents"] = {};
  const errors: Record<string, string> = {};
  let dirty = false;
  for (const id of KNOWN_ALIAS_AGENTS) {
    const row = draft[id];
    if (!row) continue;
    const display = cleanName(row.display_name);
    const aliases = mergeAliases(row, row.pending);
    agents[id] = { display_name: display, aliases };
    const saved = snapshot?.agents[id];
    if (
      !saved || display !== saved.display_name || aliases.length !== saved.aliases.length ||
      aliases.some((name, i) => name !== saved.aliases[i])
    ) dirty = true;
    if (!display) errors[id] = "请输入主昵称";
    if (aliases.length > ALIAS_LIMIT) {
      errors[id] = `最多 ${ALIAS_LIMIT} 个别名，超出 ${aliases.length - ALIAS_LIMIT} 个。请精简输入或移除已有别名。`;
      continue;
    }
    for (const name of [display, ...aliases]) {
      if (!name) continue;
      if (name.length > 32 || isUnsafeMarkdownAlias(name)) {
        errors[id] = "名称限 32 字，不能以 @ 开头或包含反引号";
      }
    }
  }
  // 内置名称和仍在使用的原有名称优先，两行同时新增同名时都提示。
  for (const { alias, agents: ids } of findAgentAliasConflicts({ agents })) {
    const key = nameKey(alias);
    const original = ids.filter((id) => {
      const saved = snapshot?.agents[id];
      return saved && [saved.display_name, ...saved.aliases].some((name) => nameKey(name) === key);
    });
    const owner = builtinAliasOwner(key) ?? (original.length === 1 ? original[0] : undefined);
    for (const id of ids) {
      if (id === owner) continue;
      errors[id] ??= owner
        ? `“${alias}”已由 ${AGENT_LABELS[owner]} 使用`
        : `“${alias}”与 ${ids.filter((other) => other !== id).map((other) => AGENT_LABELS[other]).join("、")} 重复`;
    }
  }
  return { agents, errors, dirty };
}

function aliasPreview(label: string, aliases: string[], disabled: boolean, expand: () => void) {
  const remaining = aliases.length - PREVIEW_COUNT;
  return h(
    "button",
    {
      type: "button",
      className: "alias-preview",
      disabled,
      "aria-label": `编辑 ${label} 别名，共 ${aliases.length} 个`,
      "aria-expanded": false,
      onClick: expand,
    },
    ...aliases.slice(0, PREVIEW_COUNT).map((name) =>
      h("span", { key: name, className: "alias-chip", title: name }, name),
    ),
    remaining > 0 && h("span", { className: "alias-more" }, `+${remaining}`),
    aliases.length === 0 && h("span", { className: "muted" }, "+ 添加别名"),
    panelIcon("down"),
  );
}

function aliasInput(
  label: string,
  row: AliasAgentDraft,
  disabled: boolean,
  update: (patch: Partial<AliasAgentDraft>) => void,
  collapse: () => void,
) {
  const full = row.aliases.length >= ALIAS_LIMIT && !row.pending;
  const commit = (text: string) => {
    const aliases = mergeAliases(row, text);
    if (aliases.length > ALIAS_LIMIT) {
      update({ pending: text.replace(/[\r\n]+/g, "、") });
      return;
    }
    update({ aliases, pending: "" });
  };
  const input = h("input", {
    type: "text",
    className: "alias-list-input",
    "aria-label": `${label} 别名`,
    autoFocus: true,
    readOnly: full,
    value: row.pending,
    placeholder: full ? "已满，删除后可添加" : "输入别名，回车添加",
    disabled,
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      const value = event.target.value;
      if (!(event.nativeEvent as InputEvent).isComposing && /[,，、]/.test(value)) commit(value);
      else update({ pending: value });
    },
    onPaste: (event: ClipboardEvent<HTMLInputElement>) => {
      if (full) return;
      const text = event.clipboardData.getData("text");
      if (!/[,，、\r\n]/.test(text)) return;
      event.preventDefault();
      const input = event.currentTarget;
      commit(input.value.slice(0, input.selectionStart ?? 0) + text + input.value.slice(input.selectionEnd ?? input.value.length));
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        commit(row.pending);
        collapse();
      } else if (["Enter", ",", "，", "、"].includes(event.key)) {
        event.preventDefault();
        commit(row.pending);
      } else if (event.key === "Backspace" && !row.pending) {
        event.currentTarget.closest(".alias-editor-row")?.querySelector<HTMLButtonElement>(".alias-tag:last-child button")?.focus();
      }
    },
    onBlur: () => {
      if (row.pending) commit(row.pending);
    },
  });
  return [
    h("div", { key: "input", className: "alias-entry" },
      input,
      h("span", { className: "alias-count", role: "status" }, `${row.aliases.length}/${ALIAS_LIMIT}`),
      h("button", {
        type: "button",
        className: "btn-subtle",
        "aria-label": `收起 ${label} 别名`,
        "aria-expanded": true,
        disabled,
        onMouseDown: (event: MouseEvent<HTMLButtonElement>) => event.preventDefault(),
        onClick: collapse,
      }, panelIcon("down")),
    ),
    row.aliases.length > 0 && h("div", { key: "tags", className: "alias-tags" },
      ...row.aliases.map((name) => h(
        "span",
        { key: name, className: "alias-tag" },
        name,
        h("button", {
          type: "button",
          disabled,
          "aria-label": `删除 ${label} 别名 ${name}`,
          onMouseDown: (event: MouseEvent<HTMLButtonElement>) => event.preventDefault(),
          onClick: (event: MouseEvent<HTMLButtonElement>) => {
            event.currentTarget.closest(".alias-editor-row")?.querySelector<HTMLInputElement>(".alias-list-input")?.focus();
            update({ aliases: row.aliases.filter((item) => item !== name) });
          },
        }, panelIcon("close", 12)),
      )),
    ),
  ];
}

export function renderGeneralSettingsPane({
  showProjectLinks = false,
  prepared,
  snapshot,
  draft,
  editingAliases,
  onEditAliases,
  loading,
  saving,
  error,
  message,
  busy,
  onChangeDraft,
  onSave,
  onReset,
  onCleanupOld,
  cleanupSettings,
  savedCleanupSettings,
  cleanupLoading,
  cleanupSaving,
  cleanupError,
  cleanupMessage,
  onChangeCleanupSettings,
  onSaveCleanupSettings,
}: {
  showProjectLinks?: boolean;
  prepared: ReturnType<typeof prepareAliases>;
  snapshot: AliasSnapshotView | null;
  draft: Record<string, AliasAgentDraft>;
  editingAliases: string | null;
  onEditAliases: (id: string | null) => void;
  loading: boolean;
  saving: boolean;
  error: string;
  message: string;
  busy: boolean;
  onChangeDraft: (id: string, patch: Partial<AliasAgentDraft>) => void;
  onSave: (agents: AliasSnapshotView["agents"]) => void;
  onReset: () => void;
  onCleanupOld: () => void;
  cleanupSettings: CleanupSettingsView | null;
  savedCleanupSettings: CleanupSettingsView | null;
  cleanupLoading: boolean;
  cleanupSaving: boolean;
  cleanupError: string;
  cleanupMessage: string;
  onChangeCleanupSettings: (patch: Partial<CleanupSettingsView>) => void;
  onSaveCleanupSettings: () => void;
}) {
  const { agents, errors, dirty } = prepared;
  const disabled = loading || saving || !snapshot;
  const cleanupDisabled = cleanupLoading || cleanupSaving || busy;
  const cleanupDirty = hasCleanupChanges(cleanupSettings, savedCleanupSettings);

  function retentionRow(
    field: "relay_retention_days" | "subscription_retention_days",
    title: string,
    help: string,
  ) {
    return h("label", { className: "cleanup-setting-row" },
      h("span", { className: "cleanup-setting-copy" },
        h("span", { className: "cleanup-setting-title" }, title),
        h("span", { className: "cleanup-setting-help" }, help),
      ),
      h("select", {
        "aria-label": title,
        value: String(cleanupSettings?.[field]),
        disabled: cleanupDisabled,
        onChange: (event: ChangeEvent<HTMLSelectElement>) =>
          onChangeCleanupSettings({ [field]: Number(event.target.value) }),
      }, ...CLEANUP_RETENTION_OPTIONS.map((days) =>
        h("option", { key: days, value: String(days) }, `${days} 天`),
      )),
    );
  }

  return h(
    "div",
    { className: "setup-pane", "data-dsh-part": "general-settings-pane" },
    h(
      "div",
      { className: "setup-scroll general-settings" },
      h(
        "section",
        { className: "setup-card" },
        h("div", { className: "settings-heading" },
          h("h3", { className: "setup-card-title" }, "昵称与别名"),
          showProjectLinks && h("div", { className: "row project-links" }, ...projectLinks()),
        ),
        h("p", { className: "settings-hint" },
          `点击标签编辑，每个 Agent 最多 ${ALIAS_LIMIT} 个别名。批量粘贴可用逗号、顿号或换行分隔。`,
        ),
        snapshot?.conflicts &&
          snapshot.conflicts.length > 0 &&
          h(
            "p",
            { className: "warn small", role: "alert" },
            `检测到跨 Agent 撞名别名（已自动忽略）：${snapshot.conflicts.map((c) => `${c.alias}（${c.agents.join("/")}）`).join("；")}`,
          ),
        !snapshot
          ? loading && h("p", { className: "muted small" }, "正在读取昵称配置…")
          : h(
              "div",
              { className: "alias-editor-list" },
              h("div", { className: "alias-editor-row alias-head", "aria-hidden": true },
                h("span", null, "Agent"), h("span", null, "主昵称"), h("span", null, "别名"),
              ),
              ...ALIAS_ORDER.map(({ id, label }) => {
                const row = draft[id];
                if (!row) return null;
                return h(
                  "div",
                  { key: id, className: "alias-editor-row" },
                  h("span", { className: "alias-agent-name" }, agentMark(id), label),
                  h("input", {
                    type: "text",
                    className: "alias-display-input",
                    "aria-label": `${label} 主昵称`,
                    value: row.display_name,
                    placeholder: "主昵称",
                    disabled,
                    onChange: (event: ChangeEvent<HTMLInputElement>) =>
                      onChangeDraft(id, { display_name: event.target.value }),
                  }),
                  editingAliases === id
                    ? aliasInput(label, row, disabled, (patch) => onChangeDraft(id, patch), () => onEditAliases(null))
                    : aliasPreview(label, row.aliases, disabled, () => onEditAliases(id)),
                  errors[id] && h("span", { className: "error small", role: "alert" }, errors[id]),
                );
              }),
            ),
        h("div", { className: "settings-footer" },
          snapshot?.file && h("details", { className: "alias-file" },
            h("summary", null, "配置文件"),
            h("span", { className: "mono" }, snapshot.file),
          ),
          h("div", { className: "row" },
            h("button", {
              type: "button",
              className: "btn-subtle",
              disabled,
              onClick: () => {
                if (window.confirm("恢复所有 Agent 的默认昵称和别名并立即同步？未保存的修改将丢失。")) onReset();
              },
            }, "恢复默认"),
            h("button", {
              type: "button",
              className: "primary",
              disabled: disabled || !dirty || Object.keys(errors).length > 0,
              onClick: () => onSave(agents),
            }, saving ? "保存中…" : "保存昵称"),
          ),
        ),
        message && h("p", { className: "good small", role: "status" }, message),
        error && h("p", { className: "error small", role: "alert" }, error),
      ),
      h("section", { className: "setup-card" },
        h("h3", { className: "setup-card-title" }, "历史数据维护"),
        cleanupLoading && h("p", { className: "settings-hint" }, "正在读取清理设置…"),
        cleanupSettings && h("div", { className: "cleanup-settings" },
          h("label", { className: "cleanup-setting-row" },
            h("span", { className: "cleanup-setting-copy" },
              h("span", { className: "cleanup-setting-title" }, "自动清理历史"),
              h("span", { className: "cleanup-setting-help" }, "插件启动时清理一次，此后每 24 小时清理一次。"),
            ),
            h("input", {
              type: "checkbox",
              role: "switch",
              "aria-label": "自动清理历史",
              checked: cleanupSettings.auto_cleanup,
              disabled: cleanupDisabled,
              onChange: (event: ChangeEvent<HTMLInputElement>) =>
                onChangeCleanupSettings({ auto_cleanup: event.target.checked }),
            }),
          ),
          retentionRow("relay_retention_days", "接力记录保留期", "按最后活动时间计算。有未决任务时，保留整条接力链。"),
          retentionRow("subscription_retention_days", "订阅记录保留期", "仅用于手动清理。按创建时间计算，只清理已结束或到期的订阅。"),
        ),
        savedCleanupSettings && cleanupSettings?.subscription_retention_days !== savedCleanupSettings.subscription_retention_days &&
          h("p", { className: "settings-hint", role: "status" },
            `未保存更改，手动清理仍按已保存的 ${savedCleanupSettings.subscription_retention_days} 天执行。`),
        cleanupMessage && h("p", { className: "good small", role: "status" }, cleanupMessage),
        cleanupError && h("p", { className: "error small", role: "alert" }, cleanupError),
        cleanupSettings && savedCleanupSettings && h("div", { className: "settings-footer" },
          h("button", {
            type: "button",
            className: "danger-btn",
            disabled: cleanupDisabled,
            onClick: onCleanupOld,
          }, "立即清理订阅"),
          h("button", {
            type: "button",
            className: "primary",
            disabled: cleanupDisabled || !cleanupDirty,
            onClick: onSaveCleanupSettings,
          }, cleanupSaving ? "保存中…" : "保存清理设置"),
        ),
      ),
    ),
  );
}
