import { createElement as h } from "react";
import {
  antigravityLogo,
  claudePath,
  codexPaths,
  doubaoLogo,
  dshPath,
  grokPath,
  hermesLogo,
  workbuddyPath,
} from "./agent-logos.js";

const paths = {
  arrow: "M3 12h17m-6-6 6 6-6 6",
  reply: "M5 4v6a4 4 0 0 0 4 4h11m-6-6 6 6-6 6",
  history: "M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2",
  empty: "M4 5h16v14H4zM4 13h5l1 2h4l1-2h5",
  plus: "M12 5v14M5 12h14",
  refresh: "M20 10a8 8 0 1 0-.8 6M20 4v6h-6",
  next: "m9 6 6 6-6 6",
  down: "m6 9 6 6 6-6",
  close: "M6 6l12 12M6 18 18 6",
  general: "M3 6h7m4 0h7M3 12h11m4 0h3M3 18h3m4 0h11M10 4v4m8 2v4M6 16v4",
  agent: "M5 5h14v12H5zM9 21h6M9 10h.1m5.9 0h.1M10 14h4",
};

export function panelIcon(name: keyof typeof paths, size = 15) {
  return h(
    "svg",
    {
      viewBox: "0 0 24 24", width: size, height: size, fill: "none",
      stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round",
      strokeLinejoin: "round", "aria-hidden": true, focusable: false,
    },
    h("path", { d: paths[name] }),
  );
}

function vectorLogo(viewBox: string, paths: string[], fill = "currentColor", fillRule: "nonzero" | "evenodd" = "nonzero") {
  return h(
    "svg",
    { viewBox, fill, fillRule, focusable: false },
    ...paths.map((path, index) => h("path", { key: index, d: path })),
  );
}

function logo(agent: string) {
  switch (agent) {
    case "dsh":
      return vectorLogo("0 0 50 50", [dshPath]);
    case "claude":
      return vectorLogo("0 0 248 248", [claudePath], "#D97757");
    case "codex":
      return vectorLogo("0 0 20 20", codexPaths, "currentColor", "evenodd");
    case "agy":
      return h("img", { src: antigravityLogo, alt: "", draggable: false });
    case "hermes":
      return h("img", { src: hermesLogo, alt: "", draggable: false });
    case "doubao":
      return h("img", { src: doubaoLogo, alt: "", draggable: false });
    case "grok":
      return vectorLogo("0 0 24 24", [grokPath], "currentColor", "evenodd");
    case "workbuddy":
      return vectorLogo("0 0 24 24", [workbuddyPath], "currentColor", "evenodd");
    case "general":
      return panelIcon("general");
    default:
      return panelIcon("agent");
  }
}

export function agentMark(agent: string) {
  return h("span", { className: "agent-mark", "data-agent-logo": agent, "aria-hidden": true }, logo(agent));
}
