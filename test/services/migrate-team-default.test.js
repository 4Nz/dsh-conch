import test from "node:test";
import assert from "node:assert/strict";
import { migrateTeamDefault } from "../../lib/services/migrate-team-default.js";

function fixture(selectedDefault = "team-relay", fallback = "standard") {
  const writes = [];
  const roster = [{ id: "standard" }];
  const services = {
    loader: { async await() {} },
    agentPresets: { defaultId: selectedDefault, async list() { return roster; } },
    settings: {
      describe: () => [{ ns: "agent-preset-registry", revision: 7, value: { selectedDefault, default: fallback } }],
      async update(...args) {
        writes.push(args);
        services.agentPresets.defaultId = args[1].selectedDefault;
      },
    },
  };
  return { host: { get: name => services[name] }, services, roster, writes };
}

test("旧 TeamRelay 默认值仅迁移一次，按宿主版本写入", async () => {
  const { host, writes } = fixture();
  await migrateTeamDefault(host);
  await migrateTeamDefault(host);
  assert.deepEqual(writes, [["agent-preset-registry", { selectedDefault: "standard" }, 7]]);
});

test("优先使用可用的宿主默认模式", async () => {
  const { host, roster, writes } = fixture("team-relay", "custom");
  roster.push({ id: "custom" });
  await migrateTeamDefault(host);
  assert.equal(writes[0][1].selectedDefault, "custom");
});

test("保留其他选择、延迟注册的 TeamRelay 和加载期间的新选择，无可用目标时不写", async () => {
  const other = fixture("other"), enabled = fixture(), changed = fixture(), broken = fixture();
  enabled.services.loader.await = async () => enabled.roster.push({ id: "team-relay" });
  changed.services.agentPresets.list = async () => {
    changed.services.agentPresets.defaultId = "other";
    return changed.roster;
  };
  broken.roster[0].broken = "不可用";
  for (const { host, writes } of [other, enabled, changed, broken]) {
    await migrateTeamDefault(host);
    assert.deepEqual(writes, []);
  }
});
