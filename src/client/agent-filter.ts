import { createElement as h } from "react";
import { agentMark } from "./panel-icons.js";
import { agentName } from "./format.js";

export function agentFilter({ selected, onChange, relay = false }: {
  selected: string[];
  onChange: (agents: string[]) => void;
  relay?: boolean;
}) {
  const agents = ["claude", "codex", "agy", "hermes", "grok", "doubao", "workbuddy"];
  if (relay) agents.push("dsh", "unknown");
  return h("div", { className: "filter-pills agent-filter", role: "group",
    "aria-label": relay ? "接力 Agent 多选筛选" : "订阅 Agent 多选筛选" },
    h("button", { type: "button", className: "filter-pill" + (!selected.length ? " active" : ""),
      "aria-pressed": !selected.length, onClick: () => onChange([]) }, "全部 Agent"),
    ...agents.map(agent => h("button", { key: agent, type: "button",
      className: "filter-pill" + (selected.includes(agent) ? " active" : ""),
      "aria-pressed": selected.includes(agent),
      onClick: () => onChange(selected.includes(agent) ? selected.filter(item => item !== agent) : [...selected, agent]),
    }, agentMark(agent), agent === "dsh" ? "DSH" : agent === "unknown" ? "来源未知" : agentName(agent))),
    relay && h("span", { className: "small muted" }, "来源或目标匹配"));
}
