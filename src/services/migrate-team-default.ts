interface PresetHost {
  get(name: "loader"): { await(): Promise<void> } | undefined;
  get(name: "agentPresets"): {
    defaultId: string;
    list(): Promise<{ id: string; broken?: unknown }[]>;
  } | undefined;
  get(name: "settings"): {
    describe(options: { redactSecrets: true }): {
      ns: string;
      revision: number;
      value: { selectedDefault?: string; default?: string };
    }[];
    update(ns: string, patch: { selectedDefault: string }, revision: number): Promise<void>;
  } | undefined;
}

// 等待所有预设完成注册，保留用户通过 profile 显式启用的 TeamRelay。
export async function migrateTeamDefault(host?: PresetHost): Promise<void> {
  const loader = host?.get?.("loader");
  if (!host || !loader) return;
  await loader.await();
  const presets = host.get("agentPresets");
  const settings = host.get("settings");
  if (!settings || presets?.defaultId !== "team-relay") return;
  const entry = settings.describe({ redactSecrets: true })
    .find(row => row.ns === "agent-preset-registry");
  if (entry?.value.selectedDefault !== "team-relay") return;
  const roster = await presets.list();
  if (roster.some(row => row.id === "team-relay")) return;
  const target = [entry.value.default, "standard"].find(id =>
    id && roster.some(row => row.id === id && row.broken === undefined));
  if (!target || presets.defaultId !== "team-relay") return;
  // 使用宿主版本检查，避免覆盖启动期间用户刚保存的选择。
  await settings.update(entry.ns, { selectedDefault: target }, entry.revision);
}
