import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { readFileSync } from "node:fs";
import { sha256Hex } from "./crypto.js";

export type ListenMode = "loopback" | "interfaces" | "all";

export interface InterfaceOption {
  name: string;
  address: string;
  family: "IPv4" | "IPv6";
  kind: "loopback" | "tailscale" | "wireguard" | "lan" | "other";
}

export function isPrivateOrTailscaleIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^::ffff:/, "");
  if (ip === "::1") return true;
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:")) return true;
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 127) return true; // loopback
  if (a === 10) return true; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // link-local
  return false;
}

export function classifyInterface(name: string, address: string): InterfaceOption["kind"] {
  const lower = name.toLowerCase();
  const normalized = address.toLowerCase().replace(/^::ffff:/, "");
  if (normalized === "::1" || normalized.startsWith("127.")) return "loopback";
  const parts = normalized.split(".").map(Number);
  if (
    lower.includes("tailscale") ||
    lower.startsWith("utun") && parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127 ||
    (parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127)
  ) {
    return "tailscale";
  }
  if (lower.startsWith("wg") || lower.includes("wireguard")) return "wireguard";
  if (isPrivateOrTailscaleIp(address)) return "lan";
  return "other";
}

export function listNetworkInterfaces(): InterfaceOption[] {
  const map = networkInterfaces();
  const result: InterfaceOption[] = [];
  for (const [name, addrs] of Object.entries(map)) {
    if (!addrs) continue;
    for (const info of addrs) {
      if (info.family !== "IPv4") continue;
      result.push({
        name,
        address: info.address,
        family: "IPv4",
        kind: classifyInterface(name, info.address),
      });
    }
  }
  return result;
}

export interface ValidatedEndpoint {
  url: URL;
  protocol: "http:" | "https:";
  resolvedIp: string | null;
}

export class EndpointPolicyError extends Error {
  constructor(
    readonly code:
      | "invalid_url"
      | "tls_required"
      | "dns_error"
      | "connection_refused"
      | "timeout"
      | "tls_error"
      | "redirect_rejected"
      | "payload_too_large"
      | "gate_closed_or_tunnel_down"
      | "wrong_service"
      | "unreachable_need_tunnel",
    message: string,
  ) {
    super(message);
    this.name = "EndpointPolicyError";
  }
}

export async function validateOutboundEndpoint(
  rawUrl: string,
  options?: { lookupFn?: (host: string) => Promise<string[]> },
): Promise<ValidatedEndpoint> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new EndpointPolicyError("invalid_url", "远程地址格式无效，请提供完整的 http:// 或 https:// 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new EndpointPolicyError("invalid_url", "仅支持 http:// 或 https:// 协议");
  }
  if (parsed.username || parsed.password) {
    throw new EndpointPolicyError("invalid_url", "远程地址中不得包含账号密码");
  }
  const host = parsed.hostname;
  if (!host) {
    throw new EndpointPolicyError("invalid_url", "缺少主机名");
  }
  if (parsed.protocol === "https:") {
    return { url: parsed, protocol: "https:", resolvedIp: isIP(host) ? host : null };
  }
  // http:// 必须校验解析后的实际 IP（防 DNS 重绑定与公网明文传输）
  let ips: string[];
  if (isIP(host)) {
    ips = [host];
  } else {
    try {
      ips = options?.lookupFn
        ? await options.lookupFn(host)
        : (await lookup(host, { all: true })).map((item) => item.address);
    } catch {
      throw new EndpointPolicyError("dns_error", `无法解析主机名 ${host}`);
    }
  }
  if (ips.length === 0 || !ips.every((ip) => isPrivateOrTailscaleIp(ip))) {
    throw new EndpointPolicyError(
      "tls_required",
      "公网地址禁止使用明文 HTTP；仅局域网（RFC1918）、Tailscale（100.64.0.0/10）和本机回环允许 HTTP，跨公网请使用 HTTPS 或 Tunnel",
    );
  }
  return { url: parsed, protocol: "http:", resolvedIp: ips[0]! };
}

export function detectHtmlProxyError(
  contentType: string,
  bodyText: string,
): { code: "gate_closed_or_tunnel_down" | "wrong_service"; message: string } | null {
  const ct = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct === "application/json") return null;
  if (/ERR_NGROK_\d+/i.test(bodyText) || /ngrok/i.test(bodyText) && /502|offline|tunnel|failed to complete tunnel connection/i.test(bodyText)) {
    return {
      code: "gate_closed_or_tunnel_down",
      message: "ngrok 隧道在线但目标机海螺远程总闸未开启或隧道已断开（ERR_NGROK）",
    };
  }
  if (ct.includes("html") || /<!doctype html|<html/i.test(bodyText.slice(0, 256))) {
    return {
      code: "wrong_service",
      message: "目标地址返回了 HTML 页面（可能是代理拦截页、网关页或其他 Web 服务），不是海螺远程设备接口",
    };
  }
  return null;
}

export interface RemoteHttpResponse {
  status: number;
  headers: Record<string, string>;
  rawBody: Buffer;
  bodyText: string;
}

export async function remoteHttpRequest(input: {
  endpointUrl: string;
  path: string;
  method: "POST" | "GET";
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxResponseBytes?: number;
  tlsCaOrPin?: string | null;
  lookupFn?: (host: string) => Promise<string[]>;
}): Promise<RemoteHttpResponse> {
  const validated = await validateOutboundEndpoint(input.endpointUrl, {
    lookupFn: input.lookupFn,
  });
  const basePath = validated.url.pathname.replace(/\/+$/, "");
  const reqPath = `${basePath}${input.path.startsWith("/") ? input.path : `/${input.path}`}`;
  const timeoutMs = input.timeoutMs ?? 12_000;
  const maxResponseBytes = input.maxResponseBytes ?? 1_600_000;
  const bodyBuf =
    input.body === undefined
      ? Buffer.alloc(0)
      : typeof input.body === "string"
        ? Buffer.from(input.body, "utf8")
        : input.body;

  const reqHeaders: Record<string, string> = {
    "user-agent": "dsh-conch-remote/1",
    "ngrok-skip-browser-warning": "1",
    ...(input.headers ?? {}),
  };
  if (bodyBuf.length > 0 && !reqHeaders["content-length"]) {
    reqHeaders["content-length"] = String(bodyBuf.length);
  }

  let ca: Buffer | undefined;
  let expectedPin: string | null = null;
  if (input.tlsCaOrPin?.trim()) {
    const pinSpec = input.tlsCaOrPin.trim();
    if (pinSpec.toLowerCase().startsWith("sha256:")) {
      expectedPin = pinSpec.slice(7).replace(/[:\s]/g, "").toLowerCase();
    } else if (pinSpec.startsWith("-----BEGIN CERTIFICATE-----")) {
      ca = Buffer.from(pinSpec, "utf8");
    } else {
      try {
        ca = readFileSync(pinSpec);
      } catch {
        throw new EndpointPolicyError("tls_error", `无法读取自定义 CA 文件：${pinSpec}`);
      }
    }
  }

  return new Promise<RemoteHttpResponse>((resolve, reject) => {
    const port = validated.url.port
      ? Number(validated.url.port)
      : validated.protocol === "https:"
        ? 443
        : 80;
    const commonOpts: http.RequestOptions = {
      hostname: validated.resolvedIp ?? validated.url.hostname,
      port,
      path: reqPath,
      method: input.method,
      headers: {
        ...reqHeaders,
        host: validated.url.host,
      },
      timeout: timeoutMs,
    };

    const req =
      validated.protocol === "https:"
        ? https.request({
            ...commonOpts,
            servername: isIP(validated.url.hostname) ? undefined : validated.url.hostname,
            ca,
            // 仅当用户显式配置了证书 SHA-256 指纹固定时允许自签证书，并在 checkServerIdentity 中强校验指纹。
            rejectUnauthorized: expectedPin ? false : true,
          })
        : http.request(commonOpts);

    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };

    if (validated.protocol === "https:" && expectedPin) {
      req.on("socket", (socket) => {
        socket.on("secureConnect", () => {
          const tlsSocket = socket as import("node:tls").TLSSocket;
          const cert = tlsSocket.getPeerCertificate();
          if (!cert || !cert.raw) {
            fail(new EndpointPolicyError("tls_error", "无法获取对端 TLS 证书"));
            return;
          }
          const actualPin = sha256Hex(cert.raw).toLowerCase();
          if (actualPin !== expectedPin) {
            fail(
              new EndpointPolicyError(
                "tls_error",
                `对端证书 SHA-256 指纹不匹配（预期 ${expectedPin.slice(0, 12)}...，实际 ${actualPin.slice(0, 12)}...）`,
              ),
            );
          }
        });
      });
    }

    req.on("timeout", () => {
      fail(new EndpointPolicyError("timeout", "连接远程设备超时（可能需要检查网络或启用穿透通道）"));
    });

    req.on("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? "";
      if (code === "ECONNREFUSED") {
        fail(
          new EndpointPolicyError(
            "connection_refused",
            "远程端口拒绝连接（请确认目标机已开启远程访问总闸且监听网卡覆盖当前网段）",
          ),
        );
      } else if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
        fail(new EndpointPolicyError("dns_error", `域名解析失败：${validated.url.hostname}`));
      } else if (code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH") {
        fail(
          new EndpointPolicyError(
            "unreachable_need_tunnel",
            "当前网络无法直达目标设备（可改用局域网 / Tailscale 等私有组网，或启用 ngrok 穿透）",
          ),
        );
      } else if (
        code.startsWith("ERR_TLS") ||
        code.includes("CERT") ||
        code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
        code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
      ) {
        fail(new EndpointPolicyError("tls_error", `TLS 证书校验失败：${err.message}`));
      } else {
        fail(new EndpointPolicyError("unreachable_need_tunnel", `网络连接失败：${err.message}`));
      }
    });

    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        fail(
          new EndpointPolicyError(
            "redirect_rejected",
            `远程地址返回重定向（HTTP ${status}），出于安全策略禁止自动重定向`,
          ),
        );
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxResponseBytes) {
          fail(
            new EndpointPolicyError(
              "payload_too_large",
              `远程响应体超过大小上限（${maxResponseBytes} 字节）`,
            ),
          );
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (settled) return;
        settled = true;
        const rawBody = Buffer.concat(chunks);
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") headers[k.toLowerCase()] = v;
          else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
        }
        resolve({
          status,
          headers,
          rawBody,
          bodyText: rawBody.toString("utf8"),
        });
      });
    });

    if (bodyBuf.length > 0) req.write(bodyBuf);
    req.end();
  });
}
