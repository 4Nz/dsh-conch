import { createElement as h, useEffect, useRef, useState } from "react";
import type { Rpc } from "./format.js";

export const REMOTE_SETTINGS_TITLE = "设备连接";

interface RemotePermissions {
  read: boolean;
  notify: boolean;
  send: boolean;
}

interface RemotePeerView {
  id: string;
  name: string;
  endpoint_url: string;
  remote_device_id: string;
  allow_local_skill_relay: boolean;
  tls_ca_or_pin: string | null;
  status: "connected" | "unreachable" | "disconnected" | "credential_revoked";
  permissions: RemotePermissions;
  agents: string[];
  last_error_code: string | null;
  last_error: string | null;
  last_seen_at: number | null;
  credential_status: "configured" | "revoked" | "missing";
}

interface RemoteGrantView {
  id: string;
  peer_device_id: string;
  peer_name: string;
  key_fingerprint: string;
  status: "pending_confirm" | "active" | "revoked";
  permissions: RemotePermissions;
  session_scope: "all" | "allowlist";
  session_allowlist: string[];
  mask_cwd: boolean;
  last_seen_at: number | null;
}

interface InterfaceOption {
  name: string;
  address: string;
  kind: "loopback" | "tailscale" | "wireguard" | "lan" | "other";
}

interface AccessStatusView {
  running: boolean;
  device_id: string;
  device_name: string;
  key_fingerprint: string;
  listen_mode: "loopback" | "interfaces" | "all";
  bound_addresses: string[];
  port: number;
  gate_expires_at: number | null;
  idle_timeout_seconds: number | null;
  available_interfaces: InterfaceOption[];
  pairing_window: {
    active: boolean;
    pairing_code?: string;
    expires_at?: number;
    failures?: number;
    cooldown_until?: number | null;
    last_invalidated_reason?: string | null;
  };
  pending_approvals: {
    pair_request_id: string;
    peer_device_id: string;
    peer_name: string;
    sas_code: string;
    created_at: number;
  }[];
  grants: RemoteGrantView[];
  max_grants: number;
  permission_checks: { path: string; exists: boolean; ok: boolean; note: string }[];
}

interface DevicesOverview {
  local: { device_id: string; identity_id: string; name: string; status: string };
  peers: RemotePeerView[];
  max_peers: number;
  remaining_slots: number;
}

interface AuditItem {
  id: number;
  event_type: string;
  peer_device_id: string | null;
  result: string;
  detail_code: string | null;
  created_at: number;
}

const PEER_STATUS_LABEL: Record<RemotePeerView["status"], string> = {
  connected: "已连接",
  unreachable: "暂时不可达",
  disconnected: "已手动断开",
  credential_revoked: "凭证已失效",
};

const IFACE_KIND_LABEL: Record<InterfaceOption["kind"], string> = {
  loopback: "回环",
  tailscale: "Tailscale",
  wireguard: "WireGuard",
  lan: "局域网",
  other: "其他",
};

const style = `
.rd-settings{color:var(--dsw-alias-label-primary,#eee);font:14px/1.6 system-ui,sans-serif;max-width:880px;margin:0 auto;padding:24px;box-sizing:border-box}
.rd-settings *{box-sizing:border-box}
.rd-settings h2{font-size:20px;margin:0 0 6px;font-weight:600}
.rd-settings h3{font-size:15px;margin:0;font-weight:600}
.rd-settings p{margin:6px 0}
.rd-muted{color:var(--dsw-alias-label-secondary,#aaa);font-size:13px}
.rd-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.rd-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.rd-card{border:1px solid var(--dsw-alias-border-l2,#555);border-radius:12px;padding:16px;margin:12px 0}
.rd-note{border-radius:8px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1,#383838);font-size:13px;margin:10px 0}
.rd-error{color:var(--dsw-alias-state-error-primary,#ffb4aa)}
.rd-badge{font-size:12px;border-radius:6px;padding:2px 8px;background:var(--dsw-alias-bg-layer-1,#3e3e3e);color:var(--dsw-alias-label-secondary,#ccc)}
.rd-good{background:#28543c66;color:#b7f0cc}
.rd-warn{background:#6e4b1666;color:#ffd28a}
.rd-bad{background:#6e222266;color:#ffb4aa}
.rd-settings button,.rd-settings input,.rd-settings select{font:inherit;color:inherit;border:1px solid var(--dsw-alias-border-l2,#555);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#373737);padding:6px 10px}
.rd-settings button{cursor:pointer}
.rd-settings button:disabled{opacity:.45;cursor:not-allowed}
.rd-primary{background:var(--dsw-alias-label-primary,#eee)!important;color:var(--dsw-alias-bg-base,#222)!important;border-color:transparent!important}
.rd-grid{display:grid;gap:10px;margin:10px 0}
.rd-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:18px;letter-spacing:2px;font-weight:700;padding:6px 12px;border-radius:8px;background:#222;display:inline-block}
.rd-tabs{display:flex;gap:8px;border-bottom:1px solid var(--dsw-alias-border-l2,#505050);margin:14px 0}
.rd-tabs button{border:0;background:transparent;border-radius:0;padding:8px 12px;border-bottom:2px solid transparent}
.rd-tabs button[aria-selected=true]{border-bottom-color:currentColor;font-weight:600}
`;

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
}

export function RemoteDeviceSettings({ rpc }: { rpc: Rpc }) {
  const [tab, setTab] = useState<"peers" | "host" | "audit">("peers");
  const [devices, setDevices] = useState<DevicesOverview | null>(null);
  const [access, setAccess] = useState<AccessStatusView | null>(null);
  const [auditItems, setAuditItems] = useState<AuditItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // 被访问端总闸配置
  const [localName, setLocalName] = useState("");
  const [listenMode, setListenMode] = useState<"loopback" | "interfaces" | "all">("loopback");
  const [selectedIfaces, setSelectedIfaces] = useState<string[]>([]);
  const [ttlOption, setTtlOption] = useState("28800"); // 默认 8 小时
  const [idleOption, setIdleOption] = useState("7200"); // 默认 2 小时
  const [approveSend, setApproveSend] = useState<Record<string, boolean>>({});
  const [approveMaskCwd, setApproveMaskCwd] = useState<Record<string, boolean>>({});

  // 主控端新增/配对表单
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [newTls, setNewTls] = useState("");
  const [newCode, setNewCode] = useState("");
  const [probeResult, setProbeResult] = useState<any>(null);
  const [pairingSession, setPairingSession] = useState<{
    pairing_session_id: string;
    sas_code: string;
    remote_device_name: string;
  } | null>(null);

  // 编辑已有连接
  const [editingPeer, setEditingPeer] = useState<RemotePeerView | null>(null);
  const [editName, setEditName] = useState("");
  const [editUrl, setEditUrl] = useState("");
  const [editTls, setEditTls] = useState("");

  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  async function call<T = any>(endpoint: string, payload: unknown = {}): Promise<T> {
    const res = await rpc.call("/api", `agent-relay/${endpoint}`, payload);
    if (!res.ok) throw new Error(res.error?.message ?? "操作失败");
    return res.value as T;
  }

  async function refresh() {
    setLoading(true);
    setError("");
    try {
      const [d, a] = await Promise.all([
        call<DevicesOverview>("remote_devices"),
        call<AccessStatusView>("remote_access_status"),
      ]);
      setDevices(d);
      setAccess(a);
      setLocalName((prev) => prev || a.device_name);
      if (a.running) setListenMode(a.listen_mode);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function refreshAudit() {
    try {
      const res = await call<{ items: AuditItem[] }>("remote_audit", { limit: 100 });
      setAuditItems(res.items ?? []);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    void refresh();
    return () => {
      if (pollTimer.current) clearInterval(pollTimer.current);
    };
  }, []);

  // 轮询配对审批结果
  useEffect(() => {
    if (!pairingSession) return;
    const id = setInterval(() => {
      void call<any>("remote_config", {
        action: "pair_poll",
        pairing_session_id: pairingSession.pairing_session_id,
      })
        .then((res) => {
          if (res.status === "approved") {
            setPairingSession(null);
            setAdding(false);
            setNewName("");
            setNewUrl("");
            setNewTls("");
            setNewCode("");
            setProbeResult(null);
            setNotice(`已完成与「${res.peer?.name ?? "远程设备"}」的配对与密钥确认`);
            void refresh();
          } else if (res.status === "rejected" || res.status === "expired") {
            setPairingSession(null);
            setError(res.status === "rejected" ? "对方拒绝了本次配对申请" : "配对请求已超时，请重新发起");
          }
        })
        .catch(() => {});
    }, 2000);
    pollTimer.current = id;
    return () => clearInterval(id);
  }, [pairingSession]);

  async function runAction(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function permTags(p: RemotePermissions) {
    const list = [];
    if (p.read) list.push("读");
    if (p.notify) list.push("通");
    if (p.send) list.push("发");
    return list.length ? list.join(" / ") : "无权限";
  }

  return h(
    "div",
    { className: "rd-settings" },
    h("style", null, style),
    h("h2", null, REMOTE_SETTINGS_TITLE),
    h(
      "p",
      { className: "rd-muted" },
      "默认所有订阅与接力均在本机运行（零改动）。可最多保存 3 个远程连接配置；直连（局域网 / Tailscale / WireGuard）可达时无需 Tunnel，跨公网可按需通过 ngrok 辅助 Skill 接入。全部跨机业务采用 Ed25519 双向签名 + AES-256-GCM 端到端加密。",
    ),
    error && h("div", { className: "rd-note rd-error" }, error),
    notice && h("div", { className: "rd-note" }, notice),
    h(
      "div",
      { className: "rd-tabs", role: "tablist" },
      h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": tab === "peers",
          onClick: () => setTab("peers"),
        },
        `远程设备（${devices?.peers.length ?? 0}/${devices?.max_peers ?? 3}）`,
      ),
      h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": tab === "host",
          onClick: () => {
            setTab("host");
            void refresh();
          },
        },
        `本机远程访问${access?.running ? "（已开启）" : "（已关闭）"}`,
      ),
      h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": tab === "audit",
          onClick: () => {
            setTab("audit");
            void refreshAudit();
          },
        },
        "安全审计",
      ),
    ),
    loading && !devices
      ? h("p", { className: "rd-muted" }, "加载中…")
      : tab === "peers"
        ? h(
            "div",
            null,
            h(
              "div",
              { className: "rd-row" },
              h("h3", null, "已保存的远程连接（主控端）"),
              h(
                "div",
                { className: "rd-actions" },
                h(
                  "button",
                  { type: "button", disabled: busy, onClick: () => void refresh() },
                  "刷新",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "rd-primary",
                    disabled: busy || (devices?.remaining_slots ?? 0) <= 0,
                    onClick: () => {
                      setAdding((v) => !v);
                      setProbeResult(null);
                      setPairingSession(null);
                    },
                  },
                  (devices?.remaining_slots ?? 0) <= 0 ? "已达上限（3/3）" : "添加远程设备",
                ),
              ),
            ),
            adding &&
              h(
                "div",
                { className: "rd-card" },
                h("h3", null, "新增远程连接（先测试连通性，直连可达免 Tunnel）"),
                h(
                  "div",
                  { className: "rd-grid" },
                  h(
                    "label",
                    null,
                    "备注名（可选）",
                    h("input", {
                      value: newName,
                      placeholder: "例如：公司 MacBook",
                      onChange: (e: any) => setNewName(e.target.value),
                    }),
                  ),
                  h(
                    "label",
                    null,
                    "目标地址（局域网 / Tailscale 允许 http://，公网强制 https://）",
                    h("input", {
                      value: newUrl,
                      placeholder: "例如：http://100.64.x.x:37422 或 https://xxx.ngrok-free.app",
                      onChange: (e: any) => setNewUrl(e.target.value),
                    }),
                  ),
                  h(
                    "label",
                    null,
                    "可选自定义 CA 路径或证书指纹（sha256:...，仅内网自签 HTTPS 时填写）",
                    h("input", {
                      value: newTls,
                      placeholder: "留空使用系统信任链",
                      onChange: (e: any) => setNewTls(e.target.value),
                    }),
                  ),
                ),
                h(
                  "div",
                  { className: "rd-actions" },
                  h(
                    "button",
                    {
                      type: "button",
                      disabled: busy || !newUrl.trim(),
                      onClick: () =>
                        void runAction(async () => {
                          const res = await call("remote_probe", {
                            endpoint_url: newUrl.trim(),
                            ...(newTls.trim() ? { tls_ca_or_pin: newTls.trim() } : {}),
                          });
                          setProbeResult(res);
                        }),
                    },
                    "1. 测试连通性",
                  ),
                ),
                probeResult &&
                  h(
                    "div",
                    { className: "rd-note" },
                    h("strong", null, probeResult.reachable ? "连通性检测通过：" : "连通性未通过："),
                    probeResult.message,
                    probeResult.guidance && h("p", { className: "rd-muted" }, probeResult.guidance),
                  ),
                h(
                  "div",
                  { className: "rd-grid", style: { marginTop: "12px" } },
                  h(
                    "label",
                    null,
                    "2. 输入目标机生成的 8 位一次性配对码",
                    h("input", {
                      value: newCode,
                      placeholder: "例如：K7M9-P2QX",
                      onChange: (e: any) => setNewCode(e.target.value),
                    }),
                  ),
                  h(
                    "div",
                    { className: "rd-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "rd-primary",
                        disabled: busy || !newUrl.trim() || !newCode.trim(),
                        onClick: () =>
                          void runAction(async () => {
                            const res = await call<any>("remote_config", {
                              action: "pair_start",
                              endpoint_url: newUrl.trim(),
                              pairing_code: newCode.trim(),
                              name: newName.trim() || undefined,
                              tls_ca_or_pin: newTls.trim() || null,
                            });
                            setPairingSession({
                              pairing_session_id: res.pairing_session_id,
                              sas_code: res.sas_code,
                              remote_device_name: res.remote_device_name,
                            });
                            setNotice("已提交配对申请，请在目标机核对下方 6 位安全码并点「同意配对」");
                          }),
                      },
                      "发起配对申请",
                    ),
                  ),
                ),
                pairingSession &&
                  h(
                    "div",
                    { className: "rd-note" },
                    h("div", null, `正在等待「${pairingSession.remote_device_name}」确认，请核对两端 6 位安全码一致：`),
                    h("div", { className: "rd-code", style: { marginTop: "8px" } }, pairingSession.sas_code),
                  ),
              ),
            editingPeer &&
              h(
                "div",
                { className: "rd-card" },
                h("h3", null, `编辑远程连接：${editingPeer.name}`),
                h(
                  "p",
                  { className: "rd-muted" },
                  "修改目标地址时将先执行双向 Ed25519 验签，确认仍是同一台设备后才保存，原订阅与游标无缝续接。",
                ),
                h(
                  "div",
                  { className: "rd-grid" },
                  h("label", null, "备注名", h("input", { value: editName, onChange: (e: any) => setEditName(e.target.value) })),
                  h("label", null, "目标地址", h("input", { value: editUrl, onChange: (e: any) => setEditUrl(e.target.value) })),
                  h("label", null, "自定义 CA / 指纹", h("input", { value: editTls, onChange: (e: any) => setEditTls(e.target.value) })),
                ),
                h(
                  "div",
                  { className: "rd-actions" },
                  h(
                    "button",
                    {
                      type: "button",
                      className: "rd-primary",
                      disabled: busy || !editName.trim() || !editUrl.trim(),
                      onClick: () =>
                        void runAction(async () => {
                          await call("remote_config", {
                            action: "update",
                            peer_id: editingPeer.id,
                            name: editName.trim(),
                            endpoint_url: editUrl.trim(),
                            tls_ca_or_pin: editTls.trim() || null,
                          });
                          setEditingPeer(null);
                          setNotice("已更新远程连接配置");
                          await refresh();
                        }),
                    },
                    "验签并保存",
                  ),
                  h("button", { type: "button", onClick: () => setEditingPeer(null) }, "取消"),
                ),
              ),
            (devices?.peers.length ?? 0) === 0
              ? h("div", { className: "rd-note" }, "尚未配置远程设备。点击上方「添加远程设备」，或直接在对话中让 DSH 引导配置。")
              : devices!.peers.map((peer) =>
                  h(
                    "div",
                    { key: peer.id, className: "rd-card" },
                    h(
                      "div",
                      { className: "rd-row" },
                      h(
                        "div",
                        null,
                        h("strong", null, peer.name),
                        " ",
                        h(
                          "span",
                          {
                            className: `rd-badge ${peer.status === "connected" ? "rd-good" : peer.status === "credential_revoked" ? "rd-bad" : peer.status === "unreachable" ? "rd-warn" : ""}`,
                          },
                          PEER_STATUS_LABEL[peer.status] ?? peer.status,
                        ),
                        " ",
                        h("span", { className: "rd-badge" }, `权限：${permTags(peer.permissions)}`),
                      ),
                      h(
                        "div",
                        { className: "rd-actions" },
                        h(
                          "button",
                          {
                            type: "button",
                            disabled: busy,
                            onClick: () =>
                              void runAction(async () => {
                                const res = await call("remote_probe", {
                                  endpoint_url: peer.endpoint_url,
                                  peer_id: peer.id,
                                });
                                setNotice(res.message);
                                await refresh();
                              }),
                          },
                          "测试",
                        ),
                        h(
                          "button",
                          {
                            type: "button",
                            disabled: busy,
                            onClick: () => {
                              setEditingPeer(peer);
                              setEditName(peer.name);
                              setEditUrl(peer.endpoint_url);
                              setEditTls(peer.tls_ca_or_pin ?? "");
                            },
                          },
                          "编辑",
                        ),
                        peer.status === "disconnected"
                          ? h(
                              "button",
                              {
                                type: "button",
                                disabled: busy,
                                onClick: () =>
                                  void runAction(async () => {
                                    const res = await call("remote_config", {
                                      action: "reconnect",
                                      peer_id: peer.id,
                                    });
                                    setNotice(res.reconnected ? "已重新连接" : `重连未成功：${res.message}`);
                                    await refresh();
                                  }),
                              },
                              "重新连接",
                            )
                          : h(
                              "button",
                              {
                                type: "button",
                                disabled: busy,
                                onClick: () =>
                                  void runAction(async () => {
                                    await call("remote_config", {
                                      action: "disconnect",
                                      peer_id: peer.id,
                                    });
                                    setNotice("已断开该设备连接（保留配对与游标）");
                                    await refresh();
                                  }),
                              },
                              "断开",
                            ),
                        h(
                          "button",
                          {
                            type: "button",
                            disabled: busy,
                            onClick: () =>
                              void runAction(async () => {
                                await call("remote_config", {
                                  action: "remove",
                                  peer_id: peer.id,
                                  confirm: true,
                                });
                                setNotice(`已移除远程连接「${peer.name}」`);
                                await refresh();
                              }),
                          },
                          "移除",
                        ),
                      ),
                    ),
                    h("p", { className: "rd-muted" }, `地址：${peer.endpoint_url} · 设备 ID：${peer.remote_device_id}`),
                    peer.last_error && h("p", { className: "rd-muted rd-error" }, `最近状态：${peer.last_error}`),
                    h(
                      "label",
                      { style: { display: "inline-flex", alignItems: "center", gap: "6px", marginTop: "6px" } },
                      h("input", {
                        type: "checkbox",
                        checked: peer.allow_local_skill_relay,
                        disabled: busy,
                        onChange: (e: any) =>
                          void runAction(async () => {
                            await call("remote_config", {
                              action: "update",
                              peer_id: peer.id,
                              allow_local_skill_relay: e.target.checked,
                            });
                            await refresh();
                          }),
                      }),
                      "允许本机外部 Agent Skill（*-notify --device）向此设备转发（默认关闭）",
                    ),
                  ),
                ),
          )
        : tab === "host"
          ? h(
              "div",
              null,
              h(
                "div",
                { className: "rd-card" },
                h(
                  "div",
                  { className: "rd-row" },
                  h("h3", null, "本机远程访问总闸（被访问端）"),
                  h(
                    "span",
                    { className: `rd-badge ${access?.running ? "rd-good" : ""}` },
                    access?.running ? "已开启" : "已关闭（默认）",
                  ),
                ),
                h(
                  "p",
                  { className: "rd-muted" },
                  `本机 ID：${access?.device_id ?? "—"} · 公钥指纹：${access?.key_fingerprint ?? "—"}`,
                ),
                h(
                  "div",
                  { className: "rd-row", style: { marginTop: "8px" } },
                  h("input", {
                    value: localName,
                    placeholder: "本机展示名",
                    onChange: (e: any) => setLocalName(e.target.value),
                  }),
                  h(
                    "button",
                    {
                      type: "button",
                      disabled: busy || !localName.trim(),
                      onClick: () =>
                        void runAction(async () => {
                          await call("remote_config", { action: "set_local_name", name: localName.trim() });
                          setNotice("已更新本机展示名");
                          await refresh();
                        }),
                    },
                    "保存名称",
                  ),
                ),
                !access?.running &&
                  h(
                    "div",
                    { className: "rd-grid", style: { marginTop: "12px" } },
                    h(
                      "label",
                      null,
                      "监听范围",
                      h(
                        "select",
                        {
                          value: listenMode,
                          onChange: (e: any) => setListenMode(e.target.value),
                        },
                        h("option", { value: "loopback" }, "仅本机回环 127.0.0.1（默认，配合 ngrok / 隧道使用）"),
                        h("option", { value: "interfaces" }, "指定网卡多选（局域网 / Tailscale / WireGuard）"),
                        h("option", { value: "all" }, "全部网卡 0.0.0.0（需确认防火墙风险）"),
                      ),
                    ),
                    listenMode === "interfaces" &&
                      h(
                        "div",
                        { className: "rd-note" },
                        ...(access?.available_interfaces ?? []).map((iface) =>
                          h(
                            "label",
                            { key: `${iface.name}-${iface.address}`, style: { display: "block", margin: "4px 0" } },
                            h("input", {
                              type: "checkbox",
                              checked: selectedIfaces.includes(iface.address),
                              onChange: (e: any) =>
                                setSelectedIfaces((prev) =>
                                  e.target.checked
                                    ? [...new Set([...prev, iface.address])]
                                    : prev.filter((x) => x !== iface.address),
                                ),
                            }),
                            ` ${iface.address} (${iface.name} · ${IFACE_KIND_LABEL[iface.kind]})`,
                          ),
                        ),
                      ),
                    h(
                      "label",
                      null,
                      "总闸自动关闭时长（TTL，防忘关长期暴露）",
                      h(
                        "select",
                        { value: ttlOption, onChange: (e: any) => setTtlOption(e.target.value) },
                        h("option", { value: "7200" }, "2 小时"),
                        h("option", { value: "28800" }, "8 小时（默认）"),
                        h("option", { value: "86400" }, "24 小时"),
                        h("option", { value: "manual" }, "手动关闭（长期开启风险较高）"),
                      ),
                    ),
                    h(
                      "label",
                      null,
                      "闲置自动关闭",
                      h(
                        "select",
                        { value: idleOption, onChange: (e: any) => setIdleOption(e.target.value) },
                        h("option", { value: "7200" }, "连续 2 小时无真实业务自动关闭（默认）"),
                        h("option", { value: "off" }, "关闭闲置自动关闭"),
                      ),
                    ),
                  ),
                h(
                  "div",
                  { className: "rd-actions", style: { marginTop: "12px" } },
                  access?.running
                    ? h(
                        "button",
                        {
                          type: "button",
                          disabled: busy,
                          onClick: () =>
                            void runAction(async () => {
                              await call("remote_access_toggle", { enabled: false });
                              setNotice("已关闭远程访问总闸并立即断开现有连接");
                              await refresh();
                            }),
                        },
                        "一键关闭总闸",
                      )
                    : h(
                        "button",
                        {
                          type: "button",
                          className: "rd-primary",
                          disabled: busy || (listenMode === "interfaces" && selectedIfaces.length === 0),
                          onClick: () =>
                            void runAction(async () => {
                              await call("remote_access_toggle", {
                                enabled: true,
                                listen_mode: listenMode,
                                interfaces: selectedIfaces,
                                confirm_all_interfaces: listenMode === "all",
                                ttl_seconds: ttlOption === "manual" ? null : Number(ttlOption),
                                confirm_manual_ttl: ttlOption === "manual",
                                idle_timeout_seconds: idleOption === "off" ? null : Number(idleOption),
                              });
                              setNotice("已开启本机远程访问总闸");
                              await refresh();
                            }),
                        },
                        "开启远程访问总闸",
                      ),
                  access?.running &&
                    h(
                      "button",
                      {
                        type: "button",
                        className: "rd-primary",
                        disabled: busy,
                        onClick: () =>
                          void runAction(async () => {
                            await call("remote_pair_code");
                            setNotice("已生成 5 分钟一次性配对码");
                            await refresh();
                          }),
                      },
                      "生成配对码",
                    ),
                  h("button", { type: "button", disabled: busy, onClick: () => void refresh() }, "刷新状态"),
                ),
                access?.running &&
                  h(
                    "div",
                    { className: "rd-note" },
                    h("div", null, `监听地址：${access.bound_addresses.join("、")}`),
                    h("div", { className: "rd-muted" }, `自动关闭时间：${access.gate_expires_at ? fmtTime(access.gate_expires_at) : "手动关闭"}`),
                  ),
                access?.pairing_window.active &&
                  h(
                    "div",
                    { className: "rd-note" },
                    h("div", null, "当前有效一次性配对码（5 分钟有效，用一次作废）："),
                    h("div", { className: "rd-code", style: { marginTop: "6px" } }, access.pairing_window.pairing_code),
                    h("p", { className: "rd-muted" }, `过期时间：${fmtTime(access.pairing_window.expires_at)}`),
                  ),
                access?.pairing_window.last_invalidated_reason &&
                  h("p", { className: "rd-muted rd-error" }, access.pairing_window.last_invalidated_reason),
              ),
              (access?.pending_approvals.length ?? 0) > 0 &&
                h(
                  "div",
                  { className: "rd-card" },
                  h("h3", null, "待人工审批的配对请求"),
                  ...access!.pending_approvals.map((req) =>
                    h(
                      "div",
                      { key: req.pair_request_id, className: "rd-note" },
                      h("div", null, `申请设备：${req.peer_name}（${req.peer_device_id}）`),
                      h("div", { style: { margin: "6px 0" } }, "请核对主控端显示的 6 位安全码一致：", h("span", { className: "rd-code" }, req.sas_code)),
                      h(
                        "div",
                        { className: "rd-actions", style: { marginBottom: "8px" } },
                        h(
                          "label",
                          null,
                          h("input", {
                            type: "checkbox",
                            checked: approveSend[req.pair_request_id] === true,
                            onChange: (e: any) =>
                              setApproveSend((prev) => ({ ...prev, [req.pair_request_id]: e.target.checked })),
                          }),
                          " 允许向已有可见会话发送消息（默认关闭）",
                        ),
                        h(
                          "label",
                          null,
                          h("input", {
                            type: "checkbox",
                            checked: approveMaskCwd[req.pair_request_id] !== false,
                            onChange: (e: any) =>
                              setApproveMaskCwd((prev) => ({ ...prev, [req.pair_request_id]: e.target.checked })),
                          }),
                          " 隐藏本机路径（external_cwd）",
                        ),
                      ),
                      h(
                        "div",
                        { className: "rd-actions" },
                        h(
                          "button",
                          {
                            type: "button",
                            className: "rd-primary",
                            disabled: busy,
                            onClick: () =>
                              void runAction(async () => {
                                await call("remote_pair_approve", {
                                  pair_request_id: req.pair_request_id,
                                  permissions: {
                                    read: true,
                                    notify: true,
                                    send: approveSend[req.pair_request_id] === true,
                                  },
                                  mask_cwd: approveMaskCwd[req.pair_request_id] !== false,
                                });
                                setNotice(`已批准「${req.peer_name}」配对，等待对方完成密钥确认`);
                                await refresh();
                              }),
                          },
                          "同意配对",
                        ),
                        h(
                          "button",
                          {
                            type: "button",
                            disabled: busy,
                            onClick: () =>
                              void runAction(async () => {
                                await call("remote_pair_reject", { pair_request_id: req.pair_request_id });
                                setNotice("已拒绝配对请求");
                                await refresh();
                              }),
                          },
                          "拒绝",
                        ),
                      ),
                    ),
                  ),
                ),
              h(
                "div",
                { className: "rd-card" },
                h("h3", null, `已授权的远端主控（${access?.grants.length ?? 0}/${access?.max_grants ?? 5}）`),
                (access?.grants.length ?? 0) === 0
                  ? h("p", { className: "rd-muted" }, "暂无已授权设备。")
                  : access!.grants.map((g) =>
                      h(
                        "div",
                        { key: g.id, className: "rd-note" },
                        h(
                          "div",
                          { className: "rd-row" },
                          h(
                            "div",
                            null,
                            h("strong", null, g.peer_name),
                            " ",
                            h("span", { className: "rd-badge" }, g.status === "active" ? "已激活" : "待确认"),
                            " ",
                            h("span", { className: "rd-badge" }, `权限：${permTags(g.permissions)}`),
                          ),
                          h(
                            "div",
                            { className: "rd-actions" },
                            h(
                              "button",
                              {
                                type: "button",
                                disabled: busy,
                                onClick: () =>
                                  void runAction(async () => {
                                    await call("remote_grant_update", {
                                      grant_id: g.id,
                                      permissions: { ...g.permissions, send: !g.permissions.send },
                                    });
                                    setNotice(g.permissions.send ? "已关闭该设备的发送权限（恢复只读）" : "已开启该设备的发送消息权限");
                                    await refresh();
                                  }),
                              },
                              g.permissions.send ? "关闭发送权限" : "开启发送权限",
                            ),
                            h(
                              "button",
                              {
                                type: "button",
                                disabled: busy,
                                onClick: () =>
                                  void runAction(async () => {
                                    await call("remote_grant_revoke", { grant_id: g.id });
                                    setNotice(`已立即撤销「${g.peer_name}」的访问权限`);
                                    await refresh();
                                  }),
                              },
                              "撤销配对",
                            ),
                          ),
                        ),
                        h(
                          "p",
                          { className: "rd-muted" },
                          `指纹：${g.key_fingerprint} · 最近活跃：${fmtTime(g.last_seen_at)} · 范围：${g.session_scope === "all" ? "全部已有会话" : `白名单(${g.session_allowlist.length})`}`,
                        ),
                      ),
                    ),
              ),
              (access?.permission_checks.length ?? 0) > 0 &&
                h(
                  "div",
                  { className: "rd-card" },
                  h("h3", null, "本机密钥文件权限自检"),
                  ...access!.permission_checks.map((chk) =>
                    h("p", { key: chk.path, className: `rd-muted ${chk.ok ? "" : "rd-error"}` }, `${chk.path}：${chk.note}`),
                  ),
                ),
            )
          : h(
              "div",
              { className: "rd-card" },
              h(
                "div",
                { className: "rd-row" },
                h("h3", null, "最近安全审计记录（不含正文与密钥）"),
                h("button", { type: "button", disabled: busy, onClick: () => void refreshAudit() }, "刷新"),
              ),
              auditItems.length === 0
                ? h("p", { className: "rd-muted" }, "暂无安全审计记录。")
                : auditItems.map((item) =>
                    h(
                      "div",
                      { key: item.id, className: "rd-note" },
                      `${fmtTime(item.created_at)} · ${item.event_type} · ${item.result}${item.peer_device_id ? ` · ${item.peer_device_id}` : ""}${item.detail_code ? ` (${item.detail_code})` : ""}`,
                    ),
                  ),
            ),
  );
}
