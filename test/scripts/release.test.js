import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
files.push("skills/claude-notify/agent-notify.json", "skills/codex-notify/agent-notify.json", "skills/agy-notify/agent-notify.json", "skills/hermes-notify/agent-notify.json", "skills/grok-notify/agent-notify.json", "skills/doubao-notify/agent-notify.json", "skills/workbuddy-notify/agent-notify.json");
files.push('skills/claude-notify/SKILL.md', 'skills/claude-notify/send.mjs', 'skills/codex-notify/SKILL.md', 'skills/codex-notify/send.mjs', 'skills/agy-notify/SKILL.md', 'skills/agy-notify/send.mjs', 'skills/hermes-notify/SKILL.md', 'skills/hermes-notify/send.mjs', 'skills/grok-notify/SKILL.md', 'skills/grok-notify/send.mjs', 'skills/doubao-notify/SKILL.md', 'skills/doubao-notify/send.mjs', 'skills/workbuddy-notify/SKILL.md', 'skills/workbuddy-notify/send.mjs');
files.push('skills/claude-notify/open.mjs', 'skills/claude-notify/directory.mjs', 'skills/codex-notify/directory.mjs', 'skills/agy-notify/directory.mjs', 'skills/hermes-notify/directory.mjs', 'skills/grok-notify/directory.mjs', 'skills/claude-notify/start.mjs', 'skills/codex-notify/start.mjs', 'skills/agy-notify/start.mjs', 'skills/hermes-notify/start.mjs', 'skills/grok-notify/start.mjs', 'skills/doubao-notify/start.mjs', 'skills/workbuddy-notify/start.mjs');
const showcaseFiles = [
  "conch-cover",
  "session-handoff",
  "session-results",
  "subscriptions",
  "relay-tree",
  "aliases-maintenance",
  "claude-handoff",
].map((name) => `docs/images/showcase/${name}.png`);
files.push("README.en.md", ...showcaseFiles);
test("市场首图适配卡片比例，图集按顺序展示会话、接力树和其他功能", () => {
  const shots = JSON.parse(readFileSync(new URL("../../screenshots.json", import.meta.url), "utf8"));
  assert.deepEqual(shots, [
    "docs/images/market-cover.png",
    "docs/images/showcase/session-handoff.png",
    "docs/images/showcase/relay-tree.png",
    "docs/images/showcase/subscriptions.png",
    "docs/images/showcase/aliases-maintenance.png",
    "docs/images/showcase/session-results.png",
  ]);
  for (const path of shots) assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
  // 读取 PNG 文件头中的宽高，避免将 README 横幅误用作 132 × 88 的卡片首图。
  const cover = readFileSync(new URL(`../../${shots[0]}`, import.meta.url));
  assert.equal(cover.readUInt32BE(16) * 2, cover.readUInt32BE(20) * 3);
});
test("插件详情以 Conch 封面开头，中英文 README 的展示图顺序与安装包一致", () => {
  const base = "https://raw.githubusercontent.com/4Nz/dsh-conch/main/";
  for (const path of showcaseFiles) assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
  for (const file of ["README.md", "README.en.md"]) {
    const markdown = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    const images = [...markdown.matchAll(/!\[[^\]]*\]\(([^)]+)\)|<img\b[^>]*\bsrc=["']([^"']+)["']/gi)];
    assert.deepEqual(images.map(([, url, src]) => url ?? src), showcaseFiles.map(path => base + path), file);
  }
});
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
test("双语简介、package.json 与 README 如实说明 WorkBuddy 支持双模式与双向通知技能", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const zh = JSON.parse(readFileSync(new URL("../../locale/zh.json", import.meta.url), "utf8"));
  const en = JSON.parse(readFileSync(new URL("../../locale/en.json", import.meta.url), "utf8"));
  const readmeZh = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const readmeEn = readFileSync(new URL("../../README.en.md", import.meta.url), "utf8");
  assert.match(String(manifest.description ?? ""), /WorkBuddy/);
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.includes("workbuddy"));
  assert.match(String(zh.meta?.description ?? ""), /WorkBuddy.*远程通道.*开放平台 API/);
  assert.match(String(en.meta?.description ?? ""), /WorkBuddy.*remote channel.*Open Platform API/i);
  assert.match(readmeZh, /复用已打通的远程通道（默认推荐）/);
  assert.match(readmeZh, /手动输入配置（开放平台 API）/);
  assert.match(readmeZh, /~\/\.workbuddy\/skills/);
  assert.match(readmeEn, /Remote Channel \(default & recommended\)/i);
  assert.match(readmeEn, /Open Platform API/i);
  assert.match(readmeEn, /~\/\.workbuddy\/skills/);
});
