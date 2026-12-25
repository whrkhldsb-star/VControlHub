import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
import { registerTerminalSession } from "@/lib/server/terminal-handover";
import { rdpCertificateOptions } from "./certificate";
import { createHash, randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import type { Server } from "@prisma/client";
import { prisma } from "@/lib/db";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { BusinessError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { config } from "@/lib/config/env";
import { wsOriginAllowed } from "@/lib/auth/ws-origin";
import { isValidTcpPort } from "@/lib/runtime/listen-port";
import { assertRdpNameCertificatePolicy, resolveRdpConnectAddress } from "./protocol";
import { assertRdpHostAllowed } from "@/lib/server/rdp-profile";
import { t } from "@/lib/i18n/service-translations";

export const hashRdpValue = (value: string) => createHash("sha256").update(value).digest("hex");
// Hash only connection-bearing fields. updatedAt must NOT participate: agent
// heartbeats and cost sync rewrite unrelated columns and bump @updatedAt, which
// would invalidate the endpoint hash and tear down every live RDP session on
// the server within one 5s revalidation cycle. Enabled/OS state is rechecked
// by getRdpServer on each revalidation, so dropping updatedAt loses nothing.
export const rdpEndpointHash = (server: Server) => hashRdpValue(JSON.stringify([server.host, server.port, server.username, server.rdpPassword, server.rdpDomain, server.rdpIgnoreCertificate, server.rdpCertificateSha256, server.teamId]));
// Compare origins case-insensitively through the same centralized config the
// SSH terminal uses (config.ssh.wsAllowedOrigins). A literal env re-read with
// a case-sensitive compare here drifted from ssh-ws-proxy's lowercased match:
// "https://Example.com" was accepted by one and rejected by the other.
export function rdpOriginAllowed(origin: string) {
  return wsOriginAllowed(origin, config.ssh.wsAllowedOrigins);
}
/**
 * A node a desktop may be opened on. `resolvedAddress` is set for a node registered by host name: the one
 * address its name was resolved to and checked against, which the gateway is sent to instead of the name.
 */
export type RdpTarget = Server & { resolvedAddress?: string };
/**
 * `resolveHost: false` is for the revalidation of a running desktop: its connection is already made, so a
 * passing DNS hiccup must not end it. The address rule itself (assertRdpHostAllowed) is checked every time.
 */
export async function getRdpServer(serverId: string, session: TeamSession, options: { resolveHost?: boolean } = {}): Promise<RdpTarget> {
  const server = await prisma.server.findFirst({ where: { AND: [{ id: serverId }, serverTeamWhere(session, "connect")] } });
  // Said as what it is (no such node, or not yours to connect to): a bare 404 read "connection failed".
  if (!server) throw new NotFoundError(t("backend.rdp.serverUnavailable"));
  if (server.operatingSystem !== "WINDOWS" || !server.enabled || !server.rdpPassword) throw new BusinessError(t("backend.rdp.notEnabled"));
  rdpCertificateOptions(server);
  // A customer's node: a public IPv4 address. A platform node may be private, IPv6 or a name, which is resolved
  // before a ticket is issued and claimed, never to the hub itself or a metadata address.
  if (options.resolveHost === false) { assertRdpHostAllowed(server.host, server.origin); return server; }
  const resolvedAddress = await resolveRdpConnectAddress(server.host, server.origin);
  // A literal comes back as itself: the gateway connects to it as it is written.
  if (resolvedAddress === server.host.replace(/^\[(.+)\]$/, "$1")) return server;
  // The name is resolved once, here: the claim of a ticket keeps this address and the gateway connects to it.
  assertRdpNameCertificatePolicy(server);
  return { ...server, resolvedAddress };
}
export function guacdPort() {
  const port = Number(process.env.GUACD_PORT ?? 4822);
  if (!isValidTcpPort(port)) throw new BusinessError(t("backend.rdp.unavailable"), undefined, 503);
  return port;
}
/** guacd itself does not answer: not configured, not running, or its port is wrong. */
export class RdpGatewayDownError extends BusinessError {}
/** Only checks daemon availability, NEVER claims successful Windows authentication. */
export async function checkGuacd() {
  if (process.env.RDP_ENABLED !== "true") throw new BusinessError(t("backend.rdp.unavailable"), undefined, 503);
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: guacdPort() });
    // The deployment enables RDP but its gateway does not answer: a different repair than a disabled feature.
    const fail = () => { socket.destroy(); reject(new RdpGatewayDownError(t("backend.rdp.gatewayDown"), undefined, 503)); };
    socket.setTimeout(2000, fail);
    socket.once("error", fail);
    socket.once("connect", () => { socket.destroy(); resolve(); });
  });
}
export async function mintRdpTicket(serverId: string, session: TeamSession, cookie: string, origin: string) {
  if (!rdpOriginAllowed(origin) || !cookie) throw new ForbiddenError();
  const server = await getRdpServer(serverId, session);
  await checkGuacd();
  const token = randomBytes(32).toString("base64url");
  await prisma.rdpTicket.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.rdpTicket.create({ data: { hash: hashRdpValue(token), serverId, userId: session.userId, teamId: session.currentTeamId ?? null,
      sessionHash: hashRdpValue(cookie), origin, endpointHash: rdpEndpointHash(server), expiresAt: new Date(Date.now() + 30_000) } });
  return token;
}
/** Atomic delete is the single-use claim, including across proxy processes. */
export async function consumeRdpTicket(token: string, session: TeamSession, cookie: string, origin: string, onRevoke?: () => void): Promise<RdpTarget & { releaseRegistration?: () => void }> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !rdpOriginAllowed(origin)) throw new ForbiddenError();
  const ticket = await prisma.rdpTicket.findUnique({ where: { hash: hashRdpValue(token) } });
  if (!ticket || ticket.userId !== session.userId || ticket.teamId !== (session.currentTeamId ?? null) || ticket.sessionHash !== hashRdpValue(cookie) || ticket.origin !== origin || ticket.expiresAt.getTime() <= Date.now()) throw new ForbiddenError();
  const claim = async () => {
    const server = await getRdpServer(ticket.serverId, session);
    if (ticket.endpointHash !== rdpEndpointHash(server)) throw new ForbiddenError();
    const claimed = await prisma.rdpTicket.deleteMany({ where: { hash: ticket.hash, expiresAt: { gt: new Date() } } });
    if (claimed.count !== 1) throw new ForbiddenError();
    if (!onRevoke) return server;
    return { ...server, releaseRegistration: await registerTerminalSession(ticket.serverId, onRevoke) };
  };
  return onRevoke ? withServerInUse(ticket.serverId, claim) : claim();
}
