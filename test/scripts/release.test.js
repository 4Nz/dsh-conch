import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validatePackage } from "../../scripts/release.mjs";

const pkg = {
  name: "@nz_in_dva/dsh-conch",
  version: "0.1.0",
  icon: "./assets/plugin-icon.png",
  exports: { ".": { import: "./lib/index.js", types: "./lib/index.d.ts" }, "./client": { default: "./lib/client.js" }, "./locale/*.json": "./locale/*.json" },
  dsh: { bundle: { patch: "./cordis.patch.yml" } },
  peerDependencies: { "@deepseek-ai/cordis": "^4.0.4", "@deepseek-ai/dsh-home-paths": ">=0.2.0 <0.3.0 || ^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1", "@deepseek-ai/dsh-tools": ">=0.2.0 <0.3.0 || ^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1" },
};
const files = ["package.json", "lib/index.js", "lib/index.d.ts", "lib/client.js", "cordis.patch.yml", "assets/plugin-icon.png", "locale/en.json", "locale/zh.json", "scripts/install-skills.mjs", "skills/dsh-agent-relay/SKILL.md", "skills/dsh-notify/SKILL.md", "README.md", "CHANGELOG.md", "docs/operations/T0-T1-T3-T7-plugin-release.md"];
files.push("skills/dsh-notify/send.mjs");
files.push("skills/create-agent-notify/SKILL.md", "skills/create-agent-notify/references/contract.md", "skills/create-agent-notify/scripts/install.mjs", "skills/create-agent-notify/scripts/register.mjs");
files.push("skills/claude-notify/agent-notify.json", "skills/codex-notify/agent-notify.json", "skills/agy-notify/agent-notify.json", "skills/hermes-notify/agent-notify.json", "skills/grok-notify/agent-notify.json", "skills/doubao-notify/agent-notify.json");
files.push('skills/claude-notify/SKILL.md', 'skills/claude-notify/send.mjs', 'skills/codex-notify/SKILL.md', 'skills/codex-notify/send.mjs', 'skills/agy-notify/SKILL.md', 'skills/agy-notify/send.mjs', 'skills/hermes-notify/SKILL.md', 'skills/hermes-notify/send.mjs', 'skills/grok-notify/SKILL.md', 'skills/grok-notify/send.mjs', 'skills/doubao-notify/SKILL.md', 'skills/doubao-notify/send.mjs');
files.push('skills/claude-notify/open.mjs', 'skills/claude-notify/directory.mjs', 'skills/codex-notify/directory.mjs', 'skills/agy-notify/directory.mjs', 'skills/hermes-notify/directory.mjs', 'skills/grok-notify/directory.mjs', 'skills/claude-notify/start.mjs', 'skills/codex-notify/start.mjs', 'skills/agy-notify/start.mjs', 'skills/hermes-notify/start.mjs', 'skills/grok-notify/start.mjs', 'skills/doubao-notify/start.mjs');
const showcaseFiles = [
  "prerequisite-setup",
  "dsh-subscribe-and-pause",
  "dsh-notify-and-unread",
  "dsh-send-to-external",
  "relay-handoff-wait",
  "relay-handoff-dsh-fix",
  "relay-handoff-claude-receive",
  "team-relay",
].map((name) => `docs/images/showcase/${name}.png`);
files.push("README.en.md", ...showcaseFiles);
test("发布检查包含双语说明和全部展示图片，拒绝额外图片", () => {
  assert.doesNotThrow(() => validatePackage(pkg, files));
  for (const missing of ["README.en.md", ...showcaseFiles])
    assert.throws(() => validatePackage(pkg, files.filter((f) => f !== missing)), /缺少/);
  assert.throws(() => validatePackage(pkg, [...files, "docs/images/showcase/private.png"]), /不允许/);
});
test("发布检查拒绝缺失导出和缺失 Skill", () => {
  assert.doesNotThrow(() => validatePackage(pkg, files, "v0.1.0"));
  assert.doesNotThrow(() => validatePackage(pkg, [...files, 'README.en.md'], "v0.1.0"));
  for (const missing of ["lib/index.d.ts", ...files.filter(f => f.startsWith('skills/'))])
    assert.throws(() => validatePackage(pkg, files.filter((f) => f !== missing)), /缺少/);
});
test("发布检查拒绝源码、数据库、凭证和缓存混入安装包", () => {
  for (const path of ["src/index.ts", "lib/agent-relay.sqlite", "lib/notification-credential.json", ".env", "node_modules/test.js", "skills/.secret"])
    assert.throws(() => validatePackage(pkg, [...files, path]), /不允许/);
});
test("发布标签和包版本必须一致，非法版本不能作为产物目录", () => {
  assert.throws(() => validatePackage(pkg, files, "v0.2.0"), /标签/);
  assert.throws(() => validatePackage({ ...pkg, version: "../bad" }, files), /版本/);
});
test("发布检查阻止将 @deepseek-ai/dsh-* 放入 dependencies 或锁死单版本 peerDependencies", () => {
  assert.throws(
    () => validatePackage({ ...pkg, dependencies: { "@deepseek-ai/dsh-home-paths": "0.2.1-rc.2" } }, files),
    /dependencies/,
  );
  assert.throws(
    () => validatePackage({ ...pkg, peerDependencies: { ...pkg.peerDependencies, "@deepseek-ai/dsh-tools": "0.2.1-rc.2" } }, files),
    /peerDependencies/,
  );
  for (const missing of ["assets/plugin-icon.png", "locale/en.json", "locale/zh.json"]) {
    assert.throws(() => validatePackage(pkg, files.filter((f) => f !== missing)), /缺少/);
  }
});
test("package.json 声明同时兼容 DSH 0.2.x、0.3.x 与 0.4.x（含 0.4.0-rc.1）", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.engines?.dsh, ">=0.2.0 <0.5.0");
  for (const peer of ["@deepseek-ai/dsh-home-paths", "@deepseek-ai/dsh-tools"]) {
    const range = manifest.peerDependencies?.[peer] ?? "";
    assert.match(range, />=0\.2\.0 <0\.5\.0/);
    assert.match(range, /\^0\.3\.0-rc\.1/);
    assert.match(range, /\^0\.4\.0-rc\.1/);
  }
  assert.ok(!(manifest.dsh?.client?.inject ?? []).includes("@deepseek-ai/dsh-client-ui-settings"));
});
