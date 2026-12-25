import type { Server as HttpServer } from "node:http";
import { WebSocketServer } from "ws";
import { sessionTokenExpiresAt } from "@/lib/auth/session";
import { rateLimitIpKey } from "@/lib/rate-limit";
import { PreAuthLimiter, upgradeClientAddress } from "@/lib/ws/pre-auth-limiter";
import { ALL_SESSIONS_TOKEN_HASH, onSessionSignout, sessionTokenHash } from "@/lib/ws/session-signout";
import { rdpOriginAllowed } from "./tickets";
import { RdpConnection, type RdpGateway } from "./ws-connection";
import { authenticateRdpConnection } from "./ws-session";
import { sessionTokenFromUpgrade } from "@/lib/auth/upgrade-session";
import { MAX_PRE_AUTH_PER_ADDRESS, MAX_PRE_AUTH_SOCKETS, MAX_RDP_SESSIONS } from "./ws-policy";

export { initialDesktopSize, preSessionFailureStatus, upstreamFailureStatus } from "./ws-policy";

export function setupRdpWebSocket(server: HttpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16_384, perMessageDeflate: false,
    handleProtocols: protocols => protocols.has("guacamole") ? "guacamole" : false });
  const gateway: RdpGateway = {
    users: new Map(),
    preAuthSockets: new PreAuthLimiter(MAX_PRE_AUTH_SOCKETS, MAX_PRE_AUTH_PER_ADDRESS),
    authedSessions: 0,
    liveSessions: new Map(),
    connections: new Set(),
    opened: 0,
    stopping: false,
    authenticate: authenticateRdpConnection,
  };
  // Signing a cookie out on its device (or signout-all for the account) ends the desktops immediately.
  const detachSignout = onSessionSignout((signedOutUserId, tokenHash) => {
    for (const connection of [...gateway.connections]) {
      if (
        connection.tokenHash === tokenHash ||
        (tokenHash === ALL_SESSIONS_TOKEN_HASH && connection.userId === signedOutUserId)
      ) {
        connection.signOut();
      }
    }
  });
  server.on("upgrade", (req, socket, head) => {
    let path: string;
    try { path = new URL(req.url ?? "/", "http://localhost").pathname; } catch { socket.destroy(); return; }
    if (path !== "/rdp") return;
    if (!req.headers["sec-websocket-protocol"]?.split(",").some(v => v.trim() === "guacamole")) { socket.destroy(); return; }
    // Headroom backstop only (MAX_RDP_SESSIONS authed sessions + handshakes in
    // flight); the session cap itself is enforced once the ticket is claimed.
    // Sockets still without a ticket are counted apart, so they cannot crowd out a session.
    if (process.env.RDP_ENABLED !== "true" || !rdpOriginAllowed(req.headers.origin ?? "") || wss.clients.size >= MAX_RDP_SESSIONS * 3 || gateway.preAuthSockets.size >= MAX_PRE_AUTH_SOCKETS) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => { wss.emit("connection", ws, req); });
  });
  wss.on("connection", (ws, req) => {
    // Synchronous and query-free, before an unauthenticated place is taken: a socket without this hub's signed,
    // unexpired session cookie can never authenticate, so it must not be able to fill the pool real browsers need.
    const sessionCookie = sessionTokenFromUpgrade(req) ?? "";
    if ((sessionTokenExpiresAt(sessionCookie) ?? 0) <= Date.now()) { ws.terminate(); return; }
    // Counted per client address the way HTTP rate limits count it (an IPv6 client by its /64).
    const releasePreAuth = gateway.preAuthSockets.acquire(rateLimitIpKey(upgradeClientAddress(req)));
    if (!releasePreAuth) { ws.terminate(); return; }
    ws.once("close", releasePreAuth);
    new RdpConnection(gateway, ws, req, sessionCookie, sessionTokenHash(sessionCookie), releasePreAuth);
  });
  return () => {
    detachSignout();
    gateway.stopping = true;
    for (const connection of [...gateway.connections]) if (connection.keptSince !== undefined) connection.close("the gateway stopped");
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  };
}
