/**
 * L4 WebSocket-upgrade forwarder for the SSH terminal gateway.
 *
 * The browser terminal connects to `ws(s)://<page-host>/ssh?…`. The SSH
 * session itself lives in the standalone gateway process (`ssh-ws-proxy`,
 * port 3001 — see deploy/systemd/vcontrolhub-ssh-ws.service.example and the
 * Caddyfile `reverse_proxy /ssh 127.0.0.1:3001` route). The reverse proxy is
 * what makes the same-origin URL work in the systemd topology.
 *
 * The docker-compose topology publishes 3000/3001 directly and ships no
 * reverse-proxy container, so before this forwarder the `/ssh` upgrade hit
 * the Next.js server, which does not own that path and destroyed the socket —
 * terminals were unusable in compose deployments. When the gateway is
 * unreachable the upgrade is answered 502 instead of hanging.
 *
 * This module proxies the raw TCP upgrade bytes to the gateway: it holds no
 * SSH state, so a web-tier restart still drops the browser socket but never
 * the gateway's server-side session.
 */
import { PEER_SIGNATURE_HEADER, signUpgradePeer } from "./pre-auth-limiter";
import { PEER_ADDRESS_HEADER } from "@/lib/rate-limit/peer-address";
import { connect } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { createLogger } from "@/lib/logging";
import { parseTcpPort } from "@/lib/runtime/listen-port";
import { getWebDrainSignal, onWebDrain } from "@/lib/runtime/web-drain";

const logger = createLogger("ssh-upgrade-forwarder");

/** Loose env-map signature so callers (and tests) can pass partial overrides. */
type EnvLike = Record<string, string | undefined>;

export function sshGatewayPort(env: EnvLike = process.env): number {
  return parseTcpPort(env.SSH_WS_PORT, 3001, "SSH_WS_PORT");
}

/**
 * Split-host deployments run the gateway on a different machine than the web
 * tier; setting SSH_GATEWAY_FORWARD=0 (or off/false) opts the web process out
 * of the in-process forward so its own 404/proxy chain stays in charge.
 */
export function isSshGatewayForwardingEnabled(env: EnvLike = process.env): boolean {
  const flag = env.SSH_GATEWAY_FORWARD?.trim().toLowerCase();
  return flag !== "0" && flag !== "off" && flag !== "false";
}

export function isSshUpgradePath(rawUrl: string | undefined): boolean {
  let pathname = "/";
  try {
    pathname = new URL(rawUrl || "/", "http://localhost").pathname;
  } catch {
    return false;
  }
  return pathname === "/ssh" || pathname.startsWith("/ssh/");
}

/**
 * The remote desktop bridge (`/rdp`) runs in the same gateway process. With
 * only the app port published (the Compose layout) its upgrade reached Next
 * instead, and no Windows desktop could connect.
 */
export function isGatewayUpgradePath(rawUrl: string | undefined): boolean {
  if (isSshUpgradePath(rawUrl)) return true;
  try {
    return new URL(rawUrl || "/", "http://localhost").pathname === "/rdp";
  } catch {
    return false;
  }
}

/**
 * Handle a `/ssh` or `/rdp` upgrade by piping the raw socket to the gateway.
 * Returns true when the upgrade was handled; false lets the caller fall
 * through (disabled via SSH_GATEWAY_FORWARD=0, or another path).
 */
export function forwardSshUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  env: EnvLike = process.env,
): boolean {
  if (!isGatewayUpgradePath(request.url)) return false;
  if (!isSshGatewayForwardingEnabled(env)) return false;
  if (getWebDrainSignal().aborted) { socket.destroy(); return true; }

  const port = sshGatewayPort(env);

  const upstream = connect({ port, host: "127.0.0.1" });
  let settled = false;

  const fail = (logMessage: string, detail?: Error) => {
    if (settled) return;
    settled = true;
    logger.warn(logMessage, detail ? { error: detail.message, port } : { port });
    if (!socket.destroyed) {
      socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
    upstream.destroy();
  };

  // Until the gateway accepts the connection, a stalled connect is answered 502. The idle timeout is cleared once
  // connected: a terminal left quiet for a while is not a failed connect.
  upstream.setTimeout(5_000, () => fail("SSH gateway connect timed out"));
  upstream.once("connect", () => {
    if (settled) return;
    settled = true;
    upstream.setTimeout(0);
    logger.debug("Forwarded /ssh upgrade to gateway", { port });
    // Replay the original upgrade request verbatim — headers, session cookie
    // and handshake query are exactly what the gateway authenticates on.
    const peer = request.socket?.remoteAddress ?? "";
    const signature = signUpgradePeer(peer, request.headers["sec-websocket-key"], env.SSH_WS_SECRET?.trim() || undefined);
    upstream.write(
      `${request.method ?? "GET"} ${request.url} HTTP/1.1\r\n` +
      Object.entries(request.headers)
        .filter(([name]) => !["connection", PEER_ADDRESS_HEADER, PEER_SIGNATURE_HEADER].includes(name.toLowerCase()))
        .map(([name, value]) => `${name}: ${value}`)
        .join("\r\n") +
      (signature ? `\r\n${PEER_ADDRESS_HEADER}: ${peer}\r\n${PEER_SIGNATURE_HEADER}: ${signature}` : "") +
      "\r\nConnection: Upgrade\r\n\r\n",
    );
    if (head.length > 0) upstream.write(head);
    (socket as import("node:net").Socket).setNoDelay?.(true);
    upstream.setNoDelay(true);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  const teardown = () => {
    settled = true;
    if (!upstream.destroyed) upstream.destroy();
    if (!socket.destroyed) socket.destroy();
  };
  // Upgraded sockets are outside closeAllConnections(), including while the gateway connect is pending.
  const unregister = onWebDrain(teardown);
  const onClose = () => { unregister(); teardown(); };
  socket.once("close", onClose);
  upstream.once("close", onClose);
  // Persistent handlers: a socket can emit "error" more than once (a reset during teardown after a write error),
  // and an "error" with no listener left is thrown — one browser's broken connection would end the web process.
  upstream.on("error", (error: Error) => {
    if (!settled) fail("SSH gateway connection failed", error);
    else teardown();
  });
  socket.on("error", teardown);
  return true;
}
