import { createElement as h, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type MouseEvent } from "react";
import { agentMark, panelIcon } from "./panel-icons.js";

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
const ALIAS_LIMIT = 20;
const CLEANUP_RETENTION_OPTIONS = [7, 14, 30, 60, 90];

const ALIAS_ORDER: readonly { id: string; label: string }[] = [
  { id: "dsh", label: "DSH" },
  { id: "agy", label: "Antigravity" },
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "hermes", label: "Hermes" },
  { id: "grok", label: "Grok" },
  { id: "doubao", label: "豆包" },
];

export function snapshotToDraft(
  snapshot: AliasSnapshotView,
): Record<string, AliasAgentDraft> {
  const draft: Record<string, AliasAgentDraft> = {};
  for (const { id } of ALIAS_ORDER) {
    const entry = snapshot.agents?.[id];
    draft[id] = {
      display_name: entry?.display_name ?? "",
      aliases: entry?.aliases ?? [],
      pending: "",
    };
  }
  return draft;
}

const cleanName = (name: string) => name.replace(/\s+/g, " ").trim();
const nameKey = (name: string) => cleanName(name).toLowerCase();

function mergeAliases(row: AliasAgentDraft, text: string) {
  const seen = new Set([nameKey(row.display_name)]);
  return [...row.aliases, ...text.split(/[,，、\r\n]+/)].map(cleanName).filter((name) => {
    const key = nameKey(name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function prepareAliases(draft: Record<string, AliasAgentDraft>) {
  const agents: AliasSnapshotView["agents"] = {};
  const errors: Record<string, string> = {};
  const owners = new Map<string, string>();
  for (const { id, label } of ALIAS_ORDER) {
    const row = draft[id];
    if (!row) continue;
    const display = cleanName(row.display_name);
    const aliases = mergeAliases(row, row.pending);
    agents[id] = { display_name: display, aliases };
    if (!display) errors[id] = "请输入主昵称";
    if (aliases.length > ALIAS_LIMIT) {
      errors[id] = `最多 ${ALIAS_LIMIT} 个别名，超出 ${aliases.length - ALIAS_LIMIT} 个。请精简输入或移除已有别名。`;
      continue;
    }
    for (const name of [display, ...aliases]) {
      if (!name) continue;
      if (name.length > 32 || name.startsWith("@") || name.includes("`")) {
        errors[id] = "名称限 32 字，不能以 @ 开头或包含反引号";
      }
      const owner = owners.get(nameKey(name));
      if (owner && owner !== label) errors[id] = `“${name}”已由 ${owner} 使用`;
      owners.set(nameKey(name), label);
    }
  }
  return { agents, errors };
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
  cleanupDirty,
  cleanupError,
  cleanupMessage,
  onChangeCleanupSettings,
  onSaveCleanupSettings,
}: {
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
  cleanupDirty: boolean;
  cleanupError: string;
  cleanupMessage: string;
  onChangeCleanupSettings: (patch: Partial<CleanupSettingsView>) => void;
  onSaveCleanupSettings: () => void;
}) {
  const { agents, errors } = prepareAliases(draft);
  const disabled = loading || saving;
  const cleanupDisabled = cleanupLoading || cleanupSaving;
  const savedSubscriptionRetention =
    savedCleanupSettings?.subscription_retention_days ?? 7;
  return h(
    "div",
    { className: "setup-pane", "data-dsh-part": "general-settings-pane" },
    h(
      "div",
      { className: "setup-scroll" },
      h(
        "div",
        { className: "setup-card" },
        h(
          "div",
          { className: "setup-card-head" },
          h("h3", { className: "setup-card-title" }, "六方 Agent 昵称与别名"),
          h(
            "div",
            { className: "row" },
            h(
              "button",
              {
                type: "button",
                className: "small",
                disabled,
                onClick: () => {
                  if (window.confirm("恢复六方默认昵称并立即同步？未保存的修改将丢失。")) onReset();
                },
              },
              "恢复默认",
            ),
            h(
              "button",
              {
                type: "button",
                className: "primary small",
                disabled: disabled || !snapshot || Object.keys(errors).length > 0,
                onClick: () => onSave(agents),
              },
              saving ? "保存中…" : "保存昵称",
            ),
          ),
        ),
        h(
          "p",
          { className: "muted small" },
          `每个 Agent 最多 ${ALIAS_LIMIT} 个别名。点击别名展开编辑，支持用逗号、顿号或换行批量粘贴。`,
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
        snapshot?.file && h("details", { className: "small muted" },
          h("summary", null, "配置文件"), h("span", { className: "mono" }, snapshot.file),
        ),
        message && h("p", { className: "good small", role: "status" }, message),
        error && h("p", { className: "error small", role: "alert" }, error),
      ),
      h(
        "div",
        { className: "setup-card" },
        h(
          "div",
          { className: "setup-card-head" },
          h(
            "div",
            { className: "setup-card-heading" },
            h("h3", { className: "setup-card-title" }, "历史数据维护"),
            h(
              "p",
              { className: "muted small" },
              "按保留期自动整理已结束记录。链路中有未决任务时，整条链路保留。",
            ),
            h(
              "p",
              { className: "muted small" },
              "接力记录与正在执行的任务不会因为清理设置被删除。",
            ),
          ),
          cleanupSettings &&
            h(
              "span",
              {
                className: `setup-pill ${cleanupSettings.auto_cleanup ? "ok" : "idle"}`,
              },
              cleanupSettings.auto_cleanup ? "自动运行" : "已暂停",
            ),
        ),
        cleanupLoading &&
          h("p", { className: "muted small" }, "正在读取清理设置…"),
        cleanupSettings &&
          h(
            "div",
            { className: "cleanup-settings-grid" },
            h(
              "label",
              { className: "cleanup-setting-card cleanup-setting-toggle" },
              h(
                "span",
                { className: "cleanup-setting-copy" },
                h("span", { className: "cleanup-setting-title" }, "自动清理历史"),
                h(
                  "span",
                  { className: "cleanup-setting-help" },
                  "每天执行一次，仅清理达到保留期的终态记录",
                ),
              ),
              h("input", {
                type: "checkbox",
                checked: cleanupSettings.auto_cleanup,
                disabled: cleanupDisabled,
                onChange: (event: ChangeEvent<HTMLInputElement>) =>
                  onChangeCleanupSettings({ auto_cleanup: event.target.checked }),
              }),
            ),
            h(
              "label",
              { className: "cleanup-setting-card" },
              h(
                "span",
                { className: "cleanup-setting-copy" },
                h("span", { className: "cleanup-setting-title" }, "接力记录保留"),
                h("span", { className: "cleanup-setting-help" }, "接力完成后仍保留链路与回传摘要"),
              ),
              h(
                "select",
                {
                  value: String(cleanupSettings.relay_retention_days),
                  disabled: cleanupDisabled,
                  onChange: (event: ChangeEvent<HTMLSelectElement>) =>
                    onChangeCleanupSettings({
                      relay_retention_days: Number(event.target.value),
                    }),
                },
                ...CLEANUP_RETENTION_OPTIONS.map((days) =>
                  h("option", { key: days, value: String(days) }, `${days} 天`),
                ),
              ),
            ),
            h(
              "label",
              { className: "cleanup-setting-card" },
              h(
                "span",
                { className: "cleanup-setting-copy" },
                h("span", { className: "cleanup-setting-title" }, "订阅记录保留"),
                h("span", { className: "cleanup-setting-help" }, "结束或到期后，连同关联通知与普通消息清理"),
              ),
              h(
                "select",
                {
                  value: String(cleanupSettings.subscription_retention_days),
                  disabled: cleanupDisabled,
                  onChange: (event: ChangeEvent<HTMLSelectElement>) =>
                    onChangeCleanupSettings({
                      subscription_retention_days: Number(event.target.value),
                    }),
                },
                ...CLEANUP_RETENTION_OPTIONS.map((days) =>
                  h("option", { key: days, value: String(days) }, `${days} 天`),
                ),
              ),
            ),
          ),
        h(
          "div",
          { className: "cleanup-setting-footer" },
          h(
            "span",
            { className: "muted small" },
            cleanupSettings?.auto_cleanup
              ? "保存后从下一次每日清理开始生效"
              : "自动清理已暂停，手动清理仍可使用",
          ),
          h(
            "div",
            { className: "row" },
            h(
              "button",
              {
                type: "button",
                className: "danger-btn",
                disabled: busy,
                onClick: () => {
                  if (
                    window.confirm(
                      `删除创建满 ${savedSubscriptionRetention} 天且已结束或到期的订阅及其关联通知和普通消息？接力记录将保留。此操作不可恢复。`,
                    )
                  )
                    onCleanupOld();
                },
              },
              "立即清理订阅",
            ),
            h(
              "button",
              {
                type: "button",
                className: "primary",
                disabled: cleanupDisabled || !cleanupSettings || !cleanupDirty,
                onClick: onSaveCleanupSettings,
              },
              cleanupSaving ? "保存中…" : "保存清理设置",
            ),
          ),
        ),
        cleanupMessage && h("p", { className: "good small", role: "status" }, cleanupMessage),
        cleanupError && h("p", { className: "error small", role: "alert" }, cleanupError),
      ),
    ),
  );
}
