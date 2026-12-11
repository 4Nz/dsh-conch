import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { integer, text } from "./records.js";
import type { Agent, MessageStatus, Result } from "./types.js";

export interface RemotePermissions {
  read: boolean;
  notify: boolean;
  send: boolean;
}

export type RemotePeerStatus =
  | "connected"
  | "unreachable"
  | "disconnected"
  | "credential_revoked";

export interface RemotePeer {
  id: string;
  name: string;
  endpoint_url: string;
  endpoint_generation: number;
  remote_device_id: string;
  remote_sign_public_key: string;
  grant_generation: number;
  allow_local_skill_relay: boolean;
  tls_ca_or_pin: string | null;
  status: RemotePeerStatus;
  permissions: RemotePermissions;
  agents: Agent[];
  outbox_epoch: string | null;
  outbox_seq: number;
  last_error_code: string | null;
  last_error: string | null;
  last_seen_at: number | null;
  created_at: number;
  updated_at: number;
}

export type RemoteGrantStatus = "pending_confirm" | "active" | "revoked";
export type RemoteSessionScope = "all" | "allowlist";

export interface RemoteGrant {
  id: string;
  peer_device_id: string;
  peer_name: string;
  peer_sign_public_key: string;
  key_fingerprint: string;
  grant_generation: number;
  status: RemoteGrantStatus;
  permissions: RemotePermissions;
  session_scope: RemoteSessionScope;
  session_allowlist: string[];
  mask_cwd: boolean;
  last_seen_at: number | null;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RemoteInbound {
  peer_device_id: string;
  request_id: string;
  agent: Agent;
  external_session_id: string;
  content_hash: string;
  message_id: string | null;
  status: MessageStatus;
  external_ref: string | null;
  error: string | null;
  acked_at: number | null;
  ack_summary: string | null;
  created_at: number;
  updated_at: number;
}

export interface RemoteOutboxItem {
  grant_id: string;
  epoch: string;
  seq: number;
  event_id: string;
  origin_device_id: "local";
  agent: Agent;
  external_session_id: string;
  summary: string;
  result: Result;
  external_ref: string | null;
  created_at: number;
}

export interface RemoteAuditEntry {
  id: number;
  event_type: string;
  peer_device_id: string | null;
  result: string;
  detail_code: string | null;
  created_at: number;
}

export const DEFAULT_REMOTE_PERMISSIONS: RemotePermissions = {
  read: true,
  notify: true,
  send: false,
};

function parsePermissions(raw: unknown): RemotePermissions {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return {
      read: parsed?.read === true,
      notify: parsed?.notify === true,
      send: parsed?.send === true,
    };
  } catch {
    return { ...DEFAULT_REMOTE_PERMISSIONS };
  }
}

function parseStringList(raw: unknown): string[] {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function decodePeer(row: unknown): RemotePeer | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  return {
    id: String(r.id),
    name: String(r.name),
    endpoint_url: String(r.endpoint_url),
    endpoint_generation: Number(r.endpoint_generation),
    remote_device_id: String(r.remote_device_id),
    remote_sign_public_key: String(r.remote_sign_public_key),
    grant_generation: Number(r.grant_generation),
    allow_local_skill_relay: Number(r.allow_local_skill_relay) === 1,
    tls_ca_or_pin: typeof r.tls_ca_or_pin === "string" ? r.tls_ca_or_pin : null,
    status: String(r.status) as RemotePeerStatus,
    permissions: parsePermissions(r.permissions_json),
    agents: parseStringList(r.agents_json) as Agent[],
    outbox_epoch: typeof r.outbox_epoch === "string" ? r.outbox_epoch : null,
    outbox_seq: Number(r.outbox_seq ?? 0),
    last_error_code: typeof r.last_error_code === "string" ? r.last_error_code : null,
    last_error: typeof r.last_error === "string" ? r.last_error : null,
    last_seen_at: typeof r.last_seen_at === "number" ? r.last_seen_at : null,
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

function decodeGrant(row: unknown): RemoteGrant | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  return {
    id: String(r.id),
    peer_device_id: String(r.peer_device_id),
    peer_name: String(r.peer_name),
    peer_sign_public_key: String(r.peer_sign_public_key),
    key_fingerprint: String(r.key_fingerprint),
    grant_generation: Number(r.grant_generation),
    status: String(r.status) as RemoteGrantStatus,
    permissions: parsePermissions(r.permissions_json),
    session_scope: (String(r.session_scope) === "allowlist" ? "allowlist" : "all") as RemoteSessionScope,
    session_allowlist: parseStringList(r.session_allowlist_json),
    mask_cwd: Number(r.mask_cwd) === 1,
    last_seen_at: typeof r.last_seen_at === "number" ? r.last_seen_at : null,
    revoked_at: typeof r.revoked_at === "number" ? r.revoked_at : null,
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

function decodeInbound(row: unknown): RemoteInbound | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  return {
    peer_device_id: String(r.peer_device_id),
    request_id: String(r.request_id),
    agent: String(r.agent) as Agent,
    external_session_id: String(r.external_session_id),
    content_hash: String(r.content_hash),
    message_id: typeof r.message_id === "string" ? r.message_id : null,
    status: String(r.status) as MessageStatus,
    external_ref: typeof r.external_ref === "string" ? r.external_ref : null,
    error: typeof r.error === "string" ? r.error : null,
    acked_at: typeof r.acked_at === "number" ? r.acked_at : null,
    ack_summary: typeof r.ack_summary === "string" ? r.ack_summary : null,
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

export function createRemoteStore(db: DatabaseSync) {
  const getPeer = (id: string) =>
    decodePeer(db.prepare("SELECT * FROM relay_remote_peer WHERE id=?").get(id));
  const getPeerByRemoteDeviceId = (remoteDeviceId: string) =>
    decodePeer(
      db.prepare("SELECT * FROM relay_remote_peer WHERE remote_device_id=?").get(remoteDeviceId),
    );
  const getGrant = (id: string) =>
    decodeGrant(db.prepare("SELECT * FROM relay_remote_grant WHERE id=?").get(id));
  const getGrantByPeerDeviceId = (peerDeviceId: string) =>
    decodeGrant(
      db.prepare("SELECT * FROM relay_remote_grant WHERE peer_device_id=?").get(peerDeviceId),
    );

  return {
    peers: {
      list(): RemotePeer[] {
        return db
          .prepare("SELECT * FROM relay_remote_peer ORDER BY created_at ASC, id ASC")
          .all()
          .map((row) => decodePeer(row)!);
      },
      get: getPeer,
      getByRemoteDeviceId: getPeerByRemoteDeviceId,
      findByName(name: string): RemotePeer[] {
        return db
          .prepare("SELECT * FROM relay_remote_peer WHERE name=? ORDER BY created_at ASC, id ASC")
          .all(name)
          .map((row) => decodePeer(row)!);
      },
      upsertPaired(input: {
        id?: string;
        name: string;
        endpoint_url: string;
        remote_device_id: string;
        remote_sign_public_key: string;
        grant_generation: number;
        allow_local_skill_relay?: boolean;
        tls_ca_or_pin?: string | null;
        permissions: RemotePermissions;
        agents?: Agent[];
        now: number;
      }): RemotePeer {
        text(input.name, "name");
        text(input.endpoint_url, "endpoint_url");
        text(input.remote_device_id, "remote_device_id");
        text(input.remote_sign_public_key, "remote_sign_public_key");
        integer(input.grant_generation, "grant_generation", 1);
        integer(input.now, "now");
        return transaction(db, () => {
          const existing = getPeerByRemoteDeviceId(input.remote_device_id);
          if (existing) {
            db.prepare(
              `UPDATE relay_remote_peer SET
                name=?, endpoint_url=?, endpoint_generation=endpoint_generation+1,
                remote_sign_public_key=?, grant_generation=?,
                allow_local_skill_relay=COALESCE(?, allow_local_skill_relay),
                tls_ca_or_pin=COALESCE(?, tls_ca_or_pin),
                status='connected', permissions_json=?, agents_json=?,
                last_error_code=NULL, last_error=NULL, last_seen_at=?, updated_at=?
               WHERE id=?`,
            ).run(
              input.name.trim(),
              input.endpoint_url.trim(),
              input.remote_sign_public_key,
              input.grant_generation,
              input.allow_local_skill_relay === undefined
                ? null
                : Number(input.allow_local_skill_relay),
              input.tls_ca_or_pin === undefined ? null : input.tls_ca_or_pin,
              JSON.stringify(input.permissions),
              JSON.stringify(input.agents ?? existing.agents),
              input.now,
              input.now,
              existing.id,
            );
            return getPeer(existing.id)!;
          }
          const id = input.id ?? `peer-${randomUUID()}`;
          db.prepare(
            `INSERT INTO relay_remote_peer (
              id, name, endpoint_url, endpoint_generation, remote_device_id, remote_sign_public_key,
              grant_generation, allow_local_skill_relay, tls_ca_or_pin, status,
              permissions_json, agents_json, outbox_epoch, outbox_seq, last_seen_at, created_at, updated_at
            ) VALUES (?,?,?,1,?,?,?,?,?,'connected',?,?,NULL,0,?,?,?)`,
          ).run(
            id,
            input.name.trim(),
            input.endpoint_url.trim(),
            input.remote_device_id,
            input.remote_sign_public_key,
            input.grant_generation,
            Number(input.allow_local_skill_relay ?? false),
            input.tls_ca_or_pin ?? null,
            JSON.stringify(input.permissions),
            JSON.stringify(input.agents ?? []),
            input.now,
            input.now,
            input.now,
          );
          return getPeer(id)!;
        });
      },
      update(
        id: string,
        patch: {
          name?: string;
          endpoint_url?: string;
          bump_endpoint_generation?: boolean;
          allow_local_skill_relay?: boolean;
          tls_ca_or_pin?: string | null;
          status?: RemotePeerStatus;
          permissions?: RemotePermissions;
          agents?: Agent[];
          outbox_epoch?: string | null;
          outbox_seq?: number;
          last_error_code?: string | null;
          last_error?: string | null;
          last_seen_at?: number | null;
          expected_endpoint_generation?: number;
          now: number;
        },
      ): RemotePeer | null {
        text(id, "id");
        integer(patch.now, "now");
        return transaction(db, () => {
          const current = getPeer(id);
          if (!current) return null;
          if (
            patch.expected_endpoint_generation !== undefined &&
            current.endpoint_generation !== patch.expected_endpoint_generation
          ) {
            return null;
          }
          const nextGen = patch.bump_endpoint_generation
            ? current.endpoint_generation + 1
            : current.endpoint_generation;
          db.prepare(
            `UPDATE relay_remote_peer SET
              name=?, endpoint_url=?, endpoint_generation=?, allow_local_skill_relay=?,
              tls_ca_or_pin=?, status=?, permissions_json=?, agents_json=?,
              outbox_epoch=?, outbox_seq=?, last_error_code=?, last_error=?, last_seen_at=?, updated_at=?
             WHERE id=?`,
          ).run(
            patch.name !== undefined ? patch.name.trim() : current.name,
            patch.endpoint_url !== undefined ? patch.endpoint_url.trim() : current.endpoint_url,
            nextGen,
            patch.allow_local_skill_relay !== undefined
              ? Number(patch.allow_local_skill_relay)
              : Number(current.allow_local_skill_relay),
            patch.tls_ca_or_pin !== undefined ? patch.tls_ca_or_pin : current.tls_ca_or_pin,
            patch.status ?? current.status,
            JSON.stringify(patch.permissions ?? current.permissions),
            JSON.stringify(patch.agents ?? current.agents),
            patch.outbox_epoch !== undefined ? patch.outbox_epoch : current.outbox_epoch,
            patch.outbox_seq !== undefined ? patch.outbox_seq : current.outbox_seq,
            patch.last_error_code !== undefined ? patch.last_error_code : current.last_error_code,
            patch.last_error !== undefined ? patch.last_error : current.last_error,
            patch.last_seen_at !== undefined ? patch.last_seen_at : current.last_seen_at,
            patch.now,
            id,
          );
          return getPeer(id);
        });
      },
      remove(id: string): boolean {
        text(id, "id");
        return db.prepare("DELETE FROM relay_remote_peer WHERE id=?").run(id).changes === 1;
      },
    },

    grants: {
      list(options?: { includeRevoked?: boolean }): RemoteGrant[] {
        const sql = options?.includeRevoked
          ? "SELECT * FROM relay_remote_grant ORDER BY created_at DESC, id DESC"
          : "SELECT * FROM relay_remote_grant WHERE status!='revoked' ORDER BY created_at DESC, id DESC";
        return db.prepare(sql).all().map((row) => decodeGrant(row)!);
      },
      get: getGrant,
      getByPeerDeviceId: getGrantByPeerDeviceId,
      createOrResetPending(input: {
        peer_device_id: string;
        peer_name: string;
        peer_sign_public_key: string;
        key_fingerprint: string;
        permissions: RemotePermissions;
        session_scope: RemoteSessionScope;
        session_allowlist?: string[];
        mask_cwd?: boolean;
        now: number;
      }): RemoteGrant {
        text(input.peer_device_id, "peer_device_id");
        text(input.peer_name, "peer_name");
        text(input.peer_sign_public_key, "peer_sign_public_key");
        text(input.key_fingerprint, "key_fingerprint");
        integer(input.now, "now");
        return transaction(db, () => {
          const existing = getGrantByPeerDeviceId(input.peer_device_id);
          if (existing) {
            const nextGen = existing.grant_generation + 1;
            db.prepare(
              `UPDATE relay_remote_grant SET
                peer_name=?, peer_sign_public_key=?, key_fingerprint=?,
                grant_generation=?, status='pending_confirm',
                permissions_json=?, session_scope=?, session_allowlist_json=?,
                mask_cwd=?, revoked_at=NULL, updated_at=?
               WHERE id=?`,
            ).run(
              input.peer_name.trim(),
              input.peer_sign_public_key,
              input.key_fingerprint,
              nextGen,
              JSON.stringify(input.permissions),
              input.session_scope,
              JSON.stringify(input.session_allowlist ?? []),
              Number(input.mask_cwd ?? true),
              input.now,
              existing.id,
            );
            return getGrant(existing.id)!;
          }
          const id = `grant-${randomUUID()}`;
          db.prepare(
            `INSERT INTO relay_remote_grant (
              id, peer_device_id, peer_name, peer_sign_public_key, key_fingerprint,
              grant_generation, status, permissions_json, session_scope, session_allowlist_json,
              mask_cwd, last_seen_at, revoked_at, created_at, updated_at
            ) VALUES (?,?,?,?,?,1,'pending_confirm',?,?,?,?,NULL,NULL,?,?)`,
          ).run(
            id,
            input.peer_device_id,
            input.peer_name.trim(),
            input.peer_sign_public_key,
            input.key_fingerprint,
            JSON.stringify(input.permissions),
            input.session_scope,
            JSON.stringify(input.session_allowlist ?? []),
            Number(input.mask_cwd ?? true),
            input.now,
            input.now,
          );
          return getGrant(id)!;
        });
      },
      activate(id: string, generation: number, now: number): RemoteGrant | null {
        text(id, "id");
        integer(generation, "generation", 1);
        integer(now, "now");
        return transaction(db, () => {
          const changes = db
            .prepare(
              `UPDATE relay_remote_grant
               SET status='active', last_seen_at=?, updated_at=?
               WHERE id=? AND grant_generation=? AND status IN ('pending_confirm','active')`,
            )
            .run(now, now, id, generation).changes;
          if (changes !== 1) return null;
          const existingState = db
            .prepare("SELECT grant_id FROM relay_remote_outbox_state WHERE grant_id=?")
            .get(id);
          if (!existingState) {
            db.prepare(
              "INSERT INTO relay_remote_outbox_state(grant_id, epoch, acked_seq, next_seq, updated_at) VALUES(?,?,0,1,?)",
            ).run(id, `epoch-${randomUUID()}`, now);
          }
          return getGrant(id);
        });
      },
      updatePolicy(
        id: string,
        patch: {
          peer_name?: string;
          permissions?: RemotePermissions;
          session_scope?: RemoteSessionScope;
          session_allowlist?: string[];
          mask_cwd?: boolean;
          now: number;
        },
      ): RemoteGrant | null {
        text(id, "id");
        integer(patch.now, "now");
        return transaction(db, () => {
          const current = getGrant(id);
          if (!current || current.status === "revoked") return null;
          db.prepare(
            `UPDATE relay_remote_grant SET
              peer_name=?, permissions_json=?, session_scope=?, session_allowlist_json=?, mask_cwd=?, updated_at=?
             WHERE id=?`,
          ).run(
            patch.peer_name !== undefined ? patch.peer_name.trim() : current.peer_name,
            JSON.stringify(patch.permissions ?? current.permissions),
            patch.session_scope ?? current.session_scope,
            JSON.stringify(patch.session_allowlist ?? current.session_allowlist),
            patch.mask_cwd !== undefined ? Number(patch.mask_cwd) : Number(current.mask_cwd),
            patch.now,
            id,
          );
          return getGrant(id);
        });
      },
      touchSeen(id: string, now: number): void {
        db.prepare("UPDATE relay_remote_grant SET last_seen_at=? WHERE id=? AND status='active'").run(
          now,
          id,
        );
      },
      // 先转 DB 墓碑并清空未领 Outbox；外层调用方随后删除独立密钥文件中的 e2ee_key。
      revoke(id: string, now: number): RemoteGrant | null {
        text(id, "id");
        integer(now, "now");
        return transaction(db, () => {
          const current = getGrant(id);
          if (!current) return null;
          db.prepare(
            `UPDATE relay_remote_grant
             SET status='revoked', permissions_json='{"read":false,"notify":false,"send":false}',
                 session_allowlist_json='[]', revoked_at=?, updated_at=?
             WHERE id=?`,
          ).run(now, now, id);
          db.prepare("DELETE FROM relay_remote_outbox_item WHERE grant_id=?").run(id);
          db.prepare("DELETE FROM relay_remote_outbox_state WHERE grant_id=?").run(id);
          return getGrant(id);
        });
      },
      cleanupExpiredPending(cutoff: number): RemoteGrant[] {
        integer(cutoff, "cutoff");
        return transaction(db, () => {
          const stale = db
            .prepare(
              "SELECT * FROM relay_remote_grant WHERE status='pending_confirm' AND updated_at<=?",
            )
            .all(cutoff)
            .map((row) => decodeGrant(row)!);
          for (const g of stale) {
            db.prepare("DELETE FROM relay_remote_grant WHERE id=? AND status='pending_confirm'").run(
              g.id,
            );
          }
          return stale;
        });
      },
    },

    inbound: {
      get(peerDeviceId: string, requestId: string): RemoteInbound | null {
        return decodeInbound(
          db
            .prepare(
              "SELECT * FROM relay_remote_inbound WHERE peer_device_id=? AND request_id=?",
            )
            .get(peerDeviceId, requestId),
        );
      },
      recordStart(input: {
        peer_device_id: string;
        request_id: string;
        agent: Agent;
        external_session_id: string;
        content_hash: string;
        message_id?: string | null;
        now: number;
      }): { record: RemoteInbound; created: boolean } {
        text(input.peer_device_id, "peer_device_id");
        text(input.request_id, "request_id");
        text(input.external_session_id, "external_session_id");
        text(input.content_hash, "content_hash");
        integer(input.now, "now");
        return transaction(db, () => {
          const existing = decodeInbound(
            db
              .prepare(
                "SELECT * FROM relay_remote_inbound WHERE peer_device_id=? AND request_id=?",
              )
              .get(input.peer_device_id, input.request_id),
          );
          if (existing) return { record: existing, created: false };
          db.prepare(
            `INSERT INTO relay_remote_inbound (
              peer_device_id, request_id, agent, external_session_id, content_hash,
              message_id, status, external_ref, error, acked_at, ack_summary, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,'sending',NULL,NULL,NULL,NULL,?,?)`,
          ).run(
            input.peer_device_id,
            input.request_id,
            input.agent,
            input.external_session_id,
            input.content_hash,
            input.message_id ?? null,
            input.now,
            input.now,
          );
          return {
            record: decodeInbound(
              db
                .prepare(
                  "SELECT * FROM relay_remote_inbound WHERE peer_device_id=? AND request_id=?",
                )
                .get(input.peer_device_id, input.request_id),
            )!,
            created: true,
          };
        });
      },
      updateResult(
        peerDeviceId: string,
        requestId: string,
        patch: {
          message_id?: string | null;
          status: MessageStatus;
          external_ref?: string | null;
          error?: string | null;
          acked_at?: number | null;
          ack_summary?: string | null;
          now: number;
        },
      ): RemoteInbound | null {
        db.prepare(
          `UPDATE relay_remote_inbound SET
            message_id=COALESCE(?, message_id), status=?, external_ref=?, error=?,
            acked_at=COALESCE(?, acked_at), ack_summary=COALESCE(?, ack_summary), updated_at=?
           WHERE peer_device_id=? AND request_id=?`,
        ).run(
          patch.message_id ?? null,
          patch.status,
          patch.external_ref ?? null,
          patch.error ?? null,
          patch.acked_at ?? null,
          patch.ack_summary ?? null,
          patch.now,
          peerDeviceId,
          requestId,
        );
        return decodeInbound(
          db
            .prepare(
              "SELECT * FROM relay_remote_inbound WHERE peer_device_id=? AND request_id=?",
            )
            .get(peerDeviceId, requestId),
        );
      },
      cleanup(cutoff: number): number {
        return Number(
          db.prepare("DELETE FROM relay_remote_inbound WHERE created_at<=?").run(cutoff).changes,
        );
      },
    },

    outbox: {
      // 仅扇出 origin_device_id === 'local' 的非私密通知，按设备独立维护连续 seq。
      fanout(input: {
        event_id: string;
        origin_device_id?: string;
        agent: Agent;
        external_session_id: string;
        summary: string;
        result: Result;
        external_ref?: string | null;
        now: number;
      }): number {
        if ((input.origin_device_id ?? "local") !== "local") return 0;
        text(input.event_id, "event_id");
        text(input.external_session_id, "external_session_id");
        integer(input.now, "now");
        return transaction(db, () => {
          const activeGrants = db
            .prepare("SELECT * FROM relay_remote_grant WHERE status='active'")
            .all()
            .map((row) => decodeGrant(row)!);
          let written = 0;
          for (const grant of activeGrants) {
            if (!grant.permissions.notify) continue;
            if (
              grant.session_scope === "allowlist" &&
              !grant.session_allowlist.includes(input.external_session_id)
            ) {
              continue;
            }
            let state = db
              .prepare("SELECT * FROM relay_remote_outbox_state WHERE grant_id=?")
              .get(grant.id) as
              | { grant_id: string; epoch: string; acked_seq: number; next_seq: number }
              | undefined;
            if (!state) {
              const epoch = `epoch-${randomUUID()}`;
              db.prepare(
                "INSERT INTO relay_remote_outbox_state(grant_id, epoch, acked_seq, next_seq, updated_at) VALUES(?,?,0,1,?)",
              ).run(grant.id, epoch, input.now);
              state = { grant_id: grant.id, epoch, acked_seq: 0, next_seq: 1 };
            }
            const exists = db
              .prepare(
                "SELECT 1 FROM relay_remote_outbox_item WHERE grant_id=? AND event_id=?",
              )
              .get(grant.id, input.event_id);
            if (exists) continue;
            const seq = Number(state.next_seq);
            db.prepare(
              `INSERT INTO relay_remote_outbox_item (
                grant_id, epoch, seq, event_id, origin_device_id,
                agent, external_session_id, summary, result, external_ref, created_at
              ) VALUES (?,?,?,?,'local',?,?,?,?,?,?)`,
            ).run(
              grant.id,
              state.epoch,
              seq,
              input.event_id,
              input.agent,
              input.external_session_id,
              input.summary,
              input.result,
              input.external_ref ?? null,
              input.now,
            );
            db.prepare(
              "UPDATE relay_remote_outbox_state SET next_seq=?, updated_at=? WHERE grant_id=?",
            ).run(seq + 1, input.now, grant.id);
            written += 1;
          }
          return written;
        });
      },
      pull(
        grantId: string,
        options: { after_seq?: number; epoch?: string | null; limit?: number; now: number },
      ): {
        epoch: string;
        items: RemoteOutboxItem[];
        has_more: boolean;
        gap_detected: boolean;
        oldest_available_seq: number;
      } {
        text(grantId, "grantId");
        const limit = Math.min(Math.max(1, options.limit ?? 50), 50);
        return transaction(db, () => {
          let state = db
            .prepare("SELECT * FROM relay_remote_outbox_state WHERE grant_id=?")
            .get(grantId) as
            | { grant_id: string; epoch: string; acked_seq: number; next_seq: number }
            | undefined;
          if (!state) {
            const epoch = `epoch-${randomUUID()}`;
            db.prepare(
              "INSERT INTO relay_remote_outbox_state(grant_id, epoch, acked_seq, next_seq, updated_at) VALUES(?,?,0,1,?)",
            ).run(grantId, epoch, options.now);
            state = { grant_id: grantId, epoch, acked_seq: 0, next_seq: 1 };
          }
          const minRow = db
            .prepare(
              "SELECT MIN(seq) min_seq FROM relay_remote_outbox_item WHERE grant_id=? AND epoch=?",
            )
            .get(grantId, state.epoch) as { min_seq: number | null } | undefined;
          const oldest =
            typeof minRow?.min_seq === "number" ? minRow.min_seq : Number(state.next_seq);
          const epochMismatch =
            typeof options.epoch === "string" &&
            options.epoch.length > 0 &&
            options.epoch !== state.epoch;
          const requestedAfter = epochMismatch
            ? 0
            : Math.max(0, options.after_seq ?? Number(state.acked_seq));
          const gapDetected =
            epochMismatch || (typeof minRow?.min_seq === "number" && requestedAfter < oldest - 1);
          const effectiveAfter = gapDetected ? Math.max(0, oldest - 1) : requestedAfter;
          const rows = db
            .prepare(
              `SELECT * FROM relay_remote_outbox_item
               WHERE grant_id=? AND epoch=? AND seq>?
               ORDER BY seq ASC LIMIT ?`,
            )
            .all(grantId, state.epoch, effectiveAfter, limit + 1) as unknown as RemoteOutboxItem[];
          const items = rows.slice(0, limit);
          return {
            epoch: state.epoch,
            items,
            has_more: rows.length > limit,
            gap_detected: gapDetected,
            oldest_available_seq: oldest,
          };
        });
      },
      ack(
        grantId: string,
        input: { epoch: string; ack_seq: number; now: number },
      ): { acked_seq: number; epoch: string } | null {
        text(grantId, "grantId");
        text(input.epoch, "epoch");
        integer(input.ack_seq, "ack_seq", 0);
        integer(input.now, "now");
        return transaction(db, () => {
          const state = db
            .prepare("SELECT * FROM relay_remote_outbox_state WHERE grant_id=?")
            .get(grantId) as
            | { grant_id: string; epoch: string; acked_seq: number; next_seq: number }
            | undefined;
          if (!state || state.epoch !== input.epoch) return null;
          const maxValid = Math.max(0, Number(state.next_seq) - 1);
          const nextAck = Math.min(maxValid, Math.max(Number(state.acked_seq), input.ack_seq));
          db.prepare(
            "UPDATE relay_remote_outbox_state SET acked_seq=?, updated_at=? WHERE grant_id=?",
          ).run(nextAck, input.now, grantId);
          db.prepare(
            "DELETE FROM relay_remote_outbox_item WHERE grant_id=? AND epoch=? AND seq<=?",
          ).run(grantId, state.epoch, nextAck);
          return { acked_seq: nextAck, epoch: state.epoch };
        });
      },
      cleanup(cutoff: number, maxPerGrant = 1000): number {
        integer(cutoff, "cutoff");
        return transaction(db, () => {
          let deleted = Number(
            db.prepare("DELETE FROM relay_remote_outbox_item WHERE created_at<=?").run(cutoff)
              .changes,
          );
          const grantRows = db
            .prepare("SELECT DISTINCT grant_id FROM relay_remote_outbox_item")
            .all() as { grant_id: string }[];
          for (const { grant_id } of grantRows) {
            deleted += Number(
              db
                .prepare(
                  `DELETE FROM relay_remote_outbox_item
                   WHERE grant_id=? AND seq NOT IN (
                     SELECT seq FROM relay_remote_outbox_item
                     WHERE grant_id=? ORDER BY seq DESC LIMIT ?
                   )`,
                )
                .run(grant_id, grant_id, maxPerGrant).changes,
            );
          }
          return deleted;
        });
      },
    },

    audit: {
      append(input: {
        event_type: string;
        peer_device_id?: string | null;
        result: string;
        detail_code?: string | null;
        now: number;
      }): void {
        text(input.event_type, "event_type");
        text(input.result, "result");
        integer(input.now, "now");
        db.prepare(
          `INSERT INTO relay_remote_audit(event_type, peer_device_id, result, detail_code, created_at)
           VALUES (?,?,?,?,?)`,
        ).run(
          input.event_type,
          input.peer_device_id ?? null,
          input.result,
          input.detail_code ?? null,
          input.now,
        );
      },
      list(limit = 100): RemoteAuditEntry[] {
        const capped = Math.min(Math.max(1, limit), 500);
        return db
          .prepare("SELECT * FROM relay_remote_audit ORDER BY created_at DESC, id DESC LIMIT ?")
          .all(capped) as unknown as RemoteAuditEntry[];
      },
      cleanup(cutoff: number, maxRows = 2000): number {
        integer(cutoff, "cutoff");
        return transaction(db, () => {
          let deleted = Number(
            db.prepare("DELETE FROM relay_remote_audit WHERE created_at<=?").run(cutoff).changes,
          );
          deleted += Number(
            db
              .prepare(
                `DELETE FROM relay_remote_audit WHERE id NOT IN (
                   SELECT id FROM relay_remote_audit ORDER BY id DESC LIMIT ?
                 )`,
              )
              .run(maxRows).changes,
          );
          return deleted;
        });
      },
    },
  };
}
