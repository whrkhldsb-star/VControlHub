/**
 * The first frame of an RDP WebSocket: the ticket is claimed, the session
 * slot taken and the guacd tunnel opened, whose handshake hands Windows the
 * credentials only after the authorization is checked again while the
 * server is held against a transfer. A desktop the user has open or left a
 * moment ago is joined at guacd instead, without a sign-in to Windows. The
 * connection itself lives in ./ws-connection.
 */
import { createConnection } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { WebSocket } from "ws";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { verifySessionToken } from "@/lib/auth/session";
import { decrypt } from "@/lib/crypto/service";
import { getRdpSessionRuntimeConfig } from "@/lib/settings/runtime";
import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
import { rdpCertificateOptions } from "./certificate";
import { RDP_AUDIO_MIMETYPES, rdpAudioEnabled, rdpClipboardEnabled, rdpImageMimetypes } from "./features";
import { leaveGuacd } from "./leave-guacd";
import { GuacParser, instruction, rdpAddressLiteral } from "./protocol";
import { RDP_STATUS_GATEWAY_DOWN } from "./status";
import { checkGuacd, consumeRdpTicket, getRdpServer, guacdPort, rdpEndpointHash } from "./tickets";
import type { RdpConnection } from "./ws-connection";
import {
  JOIN_LIMIT_MS, MAX_RDP_SESSIONS, MAX_RDP_SESSIONS_PER_USER, PONG_TOLERANCE_MS, RDP_SESSION_ENDED, RDP_STATUS_FORBIDDEN,
  RDP_STATUS_TOO_MANY, RDP_STATUS_UNAUTHORIZED, preSessionFailureStatus, upstreamFailureStatus, type PreSessionStage,
} from "./ws-policy";

type RdpTarget = Awaited<ReturnType<typeof consumeRdpTicket>>;
type DesktopTunnel = {
  conn: RdpConnection;
  target: RdpTarget;
  /** The one address the claim of the ticket checked. */
  address: string;
  phase: "args" | "authorizing" | "ready" | "joining" | "stream";
  /** The connection whose desktop this one is about to go on with; none for a new desktop, and none once it is in. */
  joins?: RdpConnection;
  /** That desktop cannot be joined: a new one is opened instead. False when this tunnel is for a new one already. */
  startAnew: () => boolean;
};
/** The names guacd gives its connections; `select` takes any other word for a protocol. */
const GUACD_ID = /^\$[\w-]{1,64}$/;

/** The connection parameters guacd fills its `connect` instruction from. */
function rdpConnectOptions(conn: RdpConnection, target: RdpTarget, connectAddress: string): Record<string, string> {
  return {
    hostname: connectAddress, port: String(target.port), username: target.username,
    domain: target.rdpDomain ?? "",
    security: "nla", ...rdpCertificateOptions(target),
    ...(conn.clipboardAllowed ? {} : { "disable-copy": "true", "disable-paste": "true" }),
    "enable-drive": "false",
    "enable-printing": "false", "enable-audio-input": "false",
    ...(conn.audioAllowed ? {} : { "disable-audio": "true" }),
    "resize-method": "display-update", "server-layout": "en-us-qwerty",
    // With the graphics pipeline (GFX), FreeRDP 2 applies a resize from the
    // GFX channel's thread while a frame may be mid-paint, and guacd 1.6.0
    // aborts the whole session on that (GUAC_ASSERT in
    // guac_rdp_gdi_desktop_resize; five times in production 10-20..10-26,
    // each when a desktop was resized). Without it Windows resizes through
    // deactivate/reactivate on guacd's main thread, in order with painting.
    // guacd's colour depth without GFX defaults to 16 bits: ask for 24.
    "disable-gfx": "true", "color-depth": "24",
    "enable-wallpaper": "false", "enable-theming": "false",
  };
}

/** guacd's error instruction: audited with its status, and the session ended with that status. */
function onGuacdError(conn: RdpConnection, row: string[]) {
  // Keep why: the audit held only the server, so a run of failed logins
  // could not be told from a refused account (769), a locked one (771)
  // or an unreachable host without guacd's own log.
  conn.failureAudited = true;
  conn.endedBy ??= `guacd: ${row[2] ?? ""} ${(row[1] ?? "").slice(0, 80)}`;
  conn.audit("server.rdp.failed", { status: row[2] ?? "", message: (row[1] ?? "").slice(0, 200) });
  // Windows refusing the login arrives after "ready". Keep guacd's
  // status for it: the browser must tell a wrong account or password
  // (769) and a locked, disabled or expired account (771) from a dropped
  // connection, and must not retry a login Windows rejected — repeated
  // attempts count towards the account lockout.
  const status = row[2] ?? "";
  if (status === RDP_STATUS_UNAUTHORIZED || status === RDP_STATUS_FORBIDDEN) { conn.close("Windows refused the login", 1000, status); return; }
  if (RDP_SESSION_ENDED.has(status)) { conn.close("Windows ended the session", 1000, status); return; }
  // Unreachable, timed out, refused, or a certificate the node does not trust: each has its own status.
  conn.close("Windows RDP connection failed (check credentials, NLA and certificate)", 1011, upstreamFailureStatus(status, row[1] ?? ""));
}

/** guacd named the parameters it wants: check the authorization again while no transfer can start, then connect. */
function authorizeAndConnect(tunnel: DesktopTunnel, args: string[]) {
  const { conn, target } = tunnel;
  const socket = conn.tunnel;
  const options = rdpConnectOptions(conn, target, tunnel.address);
  void withServerInUse(target.id, async () => {
    await conn.revalidate!();
    if (conn.stopped || conn.tunnelEnding || conn.tunnel !== socket || conn.ws.readyState !== WebSocket.OPEN) return;
    // Windows asks for a password once, when the desktop is opened: guacd needs none to let another connection in.
    const password = tunnel.joins ? "" : decrypt(target.rdpPassword!);
    socket?.write(instruction("size", String(conn.desktop.width), String(conn.desktop.height), "96") + instruction("audio", ...(conn.audioAllowed ? RDP_AUDIO_MIMETYPES : [])) + instruction("video") + instruction("image", ...conn.imageMimetypes) +
      instruction("connect", ...args.map(key => key === "password" ? password : key.startsWith("VERSION_") ? "VERSION_1_5_0" : options[key] ?? "")));
    tunnel.phase = "ready";
  }).catch(() => conn.close("RDP session authorization expired", 1008));
}

/** The desktop runs: from here on what guacd sends is the browser's, whose tunnel opens with guacd's name for it. */
function startStream(tunnel: DesktopTunnel, name: string) {
  const { conn } = tunnel;
  conn.guacdId = GUACD_ID.test(name) ? name : undefined;
  tunnel.phase = "stream"; conn.markStarted(tunnel.joins);
  conn.audit("server.rdp.connected", tunnel.joins ? { resumed: "true" } : {});
  // Every return would otherwise hold on to the connection before it, and that one to the one before.
  tunnel.joins = undefined;
  conn.ws.send(instruction("", name));
}

function onGuacdInstruction(tunnel: DesktopTunnel, row: string[]) {
  const { conn } = tunnel, { ws } = conn;
  if (conn.stopped) return;
  if (row[0] === "error") { if (!tunnel.startAnew()) onGuacdError(conn, row); return; }
  if (conn.keptSince !== undefined) { conn.unseen(row); return; }
  if (tunnel.phase === "args") {
    if (row[0] !== "args") throw new Error("Expected args");
    const args = row.slice(1);
    rdpCertificateOptions(tunnel.target, args);
    tunnel.phase = "authorizing";
    authorizeAndConnect(tunnel, args);
    return;
  }
  if (tunnel.phase === "authorizing") throw new Error("Unexpected RDP handshake data");
  if (tunnel.phase === "ready") {
    if (row[0] !== "ready") throw new Error("Expected ready");
    // guacd says so before it lets a joining connection in; what it then draws for it says that it is in.
    if (tunnel.joins) tunnel.phase = "joining"; else startStream(tunnel, row[1] ?? "");
    return;
  }
  if (tunnel.phase === "joining") {
    const name = tunnel.joins!.guacdId!;
    if (!conn.takeOver()) return;
    startStream(tunnel, name);
  }
  // Clipboard and audio streams pass through only when the deployment
  // opted in; blobs/acks of allowed streams are forwarded below.
  const op = row[0] ?? "";
  const allowed = (op === "clipboard" && conn.clipboardAllowed) || (op === "audio" && conn.audioAllowed);
  if (["clipboard", "file", "pipe", "filesystem", "audio", "video"].includes(op) && !allowed) { conn.close("Unsupported RDP stream", 1008); return; }
  if (ws.bufferedAmount > 64_000_000) { conn.close("RDP backpressure limit reached"); return; }
  if (op === "sync") conn.feed.frameSent(Number(row[1]));
  conn.feed.queue(instruction(...row));
}

/**
 * Opens the connection's tunnel to guacd: for a new desktop, or into the one of `joins`, which keeps it until this
 * connection is in. One that is gone by now, or lets nobody in within JOIN_LIMIT_MS, is replaced by a new desktop.
 */
function openGuacdTunnel(conn: RdpConnection, target: RdpTarget, address: string, joins?: RdpConnection) {
  const decoder = new StringDecoder("utf8");
  const socket = createConnection({ host: "127.0.0.1", port: guacdPort() });
  conn.tunnel = socket;
  const startAnew = () => {
    if (!tunnel.joins || tunnel.phase === "stream" || conn.stopped) return false;
    clearTimeout(limit);
    socket.removeAllListeners();
    socket.on("error", () => undefined);
    leaveGuacd(socket);
    if (conn.takeOver()) openGuacdTunnel(conn, target, address);
    return true;
  };
  const tunnel: DesktopTunnel = { conn, target, address, phase: "args", joins, startAnew };
  const limit = joins ? setTimeout(startAnew, JOIN_LIMIT_MS) : undefined;
  if (joins) joins.feed.release(JOIN_LIMIT_MS); else conn.audit("server.rdp.connecting", { resolvedAddress: address });
  socket.once("connect", () => { if (!conn.tunnelEnding) socket.write(instruction("select", tunnel.joins?.guacdId ?? "rdp")); });
  // guacd went away (or never answered this connection): the gateway, not Windows.
  socket.on("error", () => conn.close("RDP gateway connection failed", 1011, String(RDP_STATUS_GATEWAY_DOWN)));
  socket.on("close", () => { if (!startAnew()) conn.tunnelClosed(); });
  const output = new GuacParser(row => onGuacdInstruction(tunnel, row));
  socket.on("data", data => {
    try { output.feed(decoder.write(data)); } catch { conn.close("Invalid RDP gateway response"); return; }
    conn.feed.flush();
  });
}

/**
 * Take the user's session slot for this server, after async authentication
 * so the process-local caps stay atomic. `joins` is the user's desktop on
 * the same server, which the connection goes on with; its slot is counted
 * until then. At the per-user cap the desktop nobody shows, or whose browser
 * has been silent longest, gives its slot up; at the gateway's, one of
 * anybody's that is only kept.
 */
function claimSessionSlot(conn: RdpConnection, userId: string, target: RdpTarget): { refused?: "tooMany" | "gatewayFull"; joins?: RdpConnection } {
  const { gateway } = conn;
  const key = `${userId}:${target.id}`;
  if (conn.outrun(key)) return {};
  let joins = gateway.liveSessions.get(key);
  if (joins && !joins.joinable(conn.endpointHash)) { joins.supersede(); joins = undefined; }
  const taken = joins ? 1 : 0;
  const userFull = () => (gateway.users.get(userId) ?? 0) - taken >= MAX_RDP_SESSIONS_PER_USER;
  const gatewayFull = () => gateway.authedSessions - taken >= MAX_RDP_SESSIONS;
  const giveUp = (given: (live: RdpConnection) => boolean, why: string) =>
    [...gateway.liveSessions.values()].filter((live) => live !== joins && given(live)).sort((a, b) => b.silentMs() - a.silentMs())[0]?.supersede(`RDP session given up for a new desktop: ${why}`);
  if (userFull()) giveUp((live) => live.userId === userId && live.silentMs() > PONG_TOLERANCE_MS, "its browser had stopped answering");
  if (userFull()) return { refused: "tooMany" };
  if (gatewayFull()) giveUp((live) => live.keptSince !== undefined, "the gateway was full and nobody showed it");
  if (gatewayFull()) return { refused: "gatewayFull" };
  conn.userId = userId; conn.serverId = target.id; conn.teamId = target.teamId;
  gateway.users.set(userId, (gateway.users.get(userId) ?? 0) + 1); gateway.authedSessions++; conn.authenticated = true; conn.leavePreAuth();
  conn.slotKey = key;
  if (!joins) conn.takeOver();
  return { joins };
}

/** Authenticate the first frame (the ticket) and open the desktop. */
export async function authenticateRdpConnection(conn: RdpConnection, token: string) {
  const { ws, sessionCookie, req } = conn;
  let tooMany = false;
  let gatewayFull = false;
  let stage: PreSessionStage = "auth";
  try {
    // Ticket travels in first WS frame, never URLs / access logs.
    const session = await verifySessionToken(sessionCookie);
    if (session.mustChangePassword || !sessionHasPermission(session, "server:ssh")) throw new Error("Denied");
    // The per-user cap is checked once the ticket names the server: a
    // reconnect to the same server replaces its old session instead.
    stage = "ticket";
    const target = await consumeRdpTicket(token, session, sessionCookie, req.headers.origin ?? "",
      () => conn.close("RDP session authorization expired", 1008));
    conn.releaseRegistration = target.releaseRegistration;
    if (conn.stopped || ws.readyState !== WebSocket.OPEN) { conn.releaseRegistration?.(); return; }
    // The one address the claim of the ticket checked. guacd is sent there and never resolves a name itself:
    // its own lookup, a moment after the check, could answer with the hub or a metadata address (DNS rebinding).
    const connectAddress = target.resolvedAddress ?? rdpAddressLiteral(target.host);
    if (!connectAddress) throw new Error("RDP host was not resolved");
    stage = "gateway";
    await checkGuacd();
    stage = "setup";
    const { idleTimeoutMs: idleMs, maxSessionMs: maxMs } = await getRdpSessionRuntimeConfig();
    conn.idleTimeoutMs = idleMs; conn.maxSessionMs = maxMs;
    conn.clipboardAllowed = rdpClipboardEnabled(); conn.audioAllowed = rdpAudioEnabled(); conn.imageMimetypes = await rdpImageMimetypes();
    if (conn.stopped || ws.readyState !== WebSocket.OPEN) return;
    const endpointHash = rdpEndpointHash(target);
    conn.endpointHash = endpointHash;
    conn.revalidate = async () => {
      const current = await verifySessionToken(sessionCookie);
      if (current.mustChangePassword || !sessionHasPermission(current, "server:ssh") || current.userId !== session.userId || current.currentTeamId !== session.currentTeamId) throw new Error("Denied");
      // The desktop is connected already: a DNS hiccup of a platform node's host name must not end it.
      if (rdpEndpointHash(await getRdpServer(target.id, current, { resolveHost: false })) !== endpointHash) throw new Error("Changed");
    };
    conn.lastRevalidatedAt = Date.now();
    const { refused, joins } = claimSessionSlot(conn, session.userId, target);
    if (refused === "tooMany") { tooMany = true; throw new Error("Too many sessions"); }
    if (refused === "gatewayFull") { gatewayFull = true; throw new Error("Gateway full"); }
    if (conn.stopped) return;
    openGuacdTunnel(conn, target, connectAddress, joins);
  } catch (error) {
    // The browser tells the user why and does not retry the cap.
    if (tooMany) conn.close("Too many RDP sessions for this user", 1008, RDP_STATUS_TOO_MANY);
    // No permission, a used ticket, a gateway that is down and a full gateway are said apart.
    else conn.close("RDP authorization or gateway unavailable", 1008, preSessionFailureStatus(stage, error, gatewayFull));
  }
}
