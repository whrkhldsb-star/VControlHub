/**
 * WebSocket-to-SSH proxy server
 * Runs on port 3001 alongside the Next.js app on port 3000.
 * Clients connect with: ws://host:3001/ssh?serverId=xxx&handshake=xxx
 * Session auth uses the HttpOnly cookie; only the short-lived handshake is in the URL.
 */

import { createHash } from "node:crypto";
import { WebSocket } from "ws";
import { auditUserAction } from "@/lib/auth/audit-log";
import { getSessionCookieName, sessionTokenExpiresAt, type SessionPayload, verifySessionToken } from "./lib/auth/session";
import { canUseSshTerminal } from "./lib/auth/ssh-access";
import { serverTeamWhere } from "./lib/auth/team-scope";
import { verifySshWsHandshakeToken } from "./lib/auth/ssh-ws-token";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { AuthError } from "./lib/errors";
import { readCookieFromHeader } from "@/lib/http/request-cookie";
import { t } from "./lib/i18n/service-translations";
import { recordWsEvent, setWsActive } from "./lib/logging/runtime-metrics";
import { getSshTerminalRuntimeConfig } from "./lib/settings/runtime";
import { createVerifiedSshConfig, resolvePinnedCustomerSshHost } from "@/lib/ssh/client";
import { decryptServerPassword, decryptSshPrivateKey, decryptSshKeyPassphrase, SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import { closeSocket } from "@/lib/ws/close-socket";
import { ALL_SESSIONS_TOKEN_HASH, onSessionSignout, sessionTokenHash } from "@/lib/ws/session-signout";
import {
	bufferEarlyMessages,
	gatewayCopy,
	refuseForCapacity,
	sendSshFrame,
	syncQueuedBytes,
	terminalPageLocale,
	trackSocketQueue,
} from "./ssh-ws-proxy/frames";
import { isOriginAllowed, reservePreAuthSlot, startGateway, wss } from "./ssh-ws-proxy/gateway";
import { logger, SSH_WS_SECRET } from "./ssh-ws-proxy/runtime";
import { endSignedOutShells, type ShellRequest } from "./ssh-ws-proxy/shells";
import { attachTerminal, TerminalAccessRefused } from "./ssh-ws-proxy/terminal";
import { resolveWindowsTerminal } from "./ssh-ws-proxy/windows";

export { parseSshWsRequestPath } from "./ssh-ws-proxy/gateway";
export { planShellReplay, safeReplayStart } from "./ssh-ws-proxy/replay";
export { loadSshWsRuntimeEnv, requireSshWsSecret, resolveSshWsListenConfig } from "./ssh-ws-proxy/runtime";
export { endAllShellsForShutdown } from "./ssh-ws-proxy/shells";
export { describeTerminalSshError, isPermanentTerminalSshError } from "./ssh-ws-proxy/ssh-transport";
export { SSH_CLOSE_REPLACED } from "./ssh-ws-proxy/terminal";

/** Enforce the same customer and per-server connection scope as the HTTP surface. */
export async function resolveServerConnection(
	serverId: string,
	session: SessionPayload,
	options: { skipDnsPin?: boolean } = {},
) {
	const srv = await prisma.server.findFirst({
		where: { id: serverId, ...serverTeamWhere(session, "connect") },
		select: {
			id: true,
			name: true,
			origin: true,
			host: true,
			port: true,
			username: true,
			enabled: true,
			operatingSystem: true,
			connectionType: true,
			password: true,
			hostKeySha256: true,
			teamId: true,
			sshKey: { select: SSH_KEY_CREDENTIAL_SELECT },
		},
	});
	if (!srv || !srv.enabled) return null;
	const connectHost =
		srv.origin === "CUSTOMER" && !options.skipDnsPin
			? await resolvePinnedCustomerSshHost(srv.host)
			: undefined;

	if (srv.operatingSystem === "WINDOWS") return resolveWindowsTerminal(srv, connectHost);

	if (srv.connectionType === "SSH_KEY" && (!srv.sshKey?.privateKey || srv.sshKey.teamId !== srv.teamId)) return null;
	if (srv.connectionType === "PASSWORD" && !srv.password) return null;

	return {
		teamId: srv.teamId,
		host: srv.host,
		...(connectHost ? { connectHost } : {}),
		port: srv.port,
		username: srv.username,
		connectionType: srv.connectionType,
		hostKeySha256: srv.hostKeySha256,
		privateKey: srv.connectionType === "SSH_KEY" ? decryptSshPrivateKey(srv.sshKey!.privateKey ?? "") : undefined,
		passphrase: srv.connectionType === "SSH_KEY" && srv.sshKey?.passphrase ? decryptSshKeyPassphrase(srv.sshKey.passphrase) : undefined,
		password: srv.connectionType === "PASSWORD" ? decryptServerPassword(srv.password ?? "") : undefined,
	};
}

type TerminalConnParams = Awaited<ReturnType<typeof resolveServerConnection>>;

function terminalEndpointHash(connParams: NonNullable<TerminalConnParams>): string {
	// Exclude ephemeral DNS-resolved `connectHost` so round-robin A/AAAA records
	// never spuriously drop live customer terminals or reject reconnect/resumes.
	const { connectHost: _ignoredConnectHost, ...stableIdentity } = connParams;
	return createHash("sha256").update(JSON.stringify(stableIdentity)).digest("hex");
}

/**
 * Build the ssh2 connect config for a terminal session.
 *
 * `enforceHostKeyPin: true` keeps the terminal channel fail-closed, matching
 * the command-execution path (service-execution refuses unpinned targets):
 * a server whose host key was never pinned is rejected during the handshake
 * instead of being silently accepted (TOFU).
 */
export function buildTerminalSshConfig(
	connParams: NonNullable<TerminalConnParams>,
	terminalRuntimeConfig: { sshKeepaliveIntervalMs: number; sshKeepaliveCountMax: number },
	onHostKeySha256?: (fingerprint: string) => void,
) {
	const sshConfig = createVerifiedSshConfig({
		host: connParams.host,
		...(connParams.connectHost ? { connectHost: connParams.connectHost } : {}),
		port: connParams.port,
		username: connParams.username,
		hostKeySha256: connParams.hostKeySha256,
		enforceHostKeyPin: true,
		...(onHostKeySha256 ? { onHostKeySha256 } : {}),
		...(connParams.connectionType === "SSH_KEY" ? { privateKey: connParams.privateKey, ...(connParams.passphrase ? { passphrase: connParams.passphrase } : {}) } : { password: connParams.password }),
	});
	sshConfig.readyTimeout = 15000;
	sshConfig.timeout = 10000;
	sshConfig.keepaliveInterval = terminalRuntimeConfig.sshKeepaliveIntervalMs;
	sshConfig.keepaliveCountMax = terminalRuntimeConfig.sshKeepaliveCountMax;
	return sshConfig;
}

// Legacy env fallback only: when the runtime settings DB read fails at boot,
// the old SSH_WS_IDLE_TIMEOUT_MS behavior keeps the reaper bounded.
const LEGACY_WS_IDLE_TIMEOUT_MS = config.ssh.wsIdleTimeoutMs;
const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = config.ssh.wsHeartbeatIntervalMs;
const DEFAULT_SSH_KEEPALIVE_INTERVAL_MS = config.ssh.keepaliveIntervalMs;
const DEFAULT_SSH_KEEPALIVE_COUNT_MAX = config.ssh.keepaliveCountMax;
/** Last pong (or connect) time per socket; see startWsHeartbeat. */
const wsLastPongAt = new WeakMap<WebSocket, number>();
let wsHeartbeatTimer: NodeJS.Timeout | null = null;

async function getSshTerminalRuntimeConfigWithFallback() {
	try {
		return await getSshTerminalRuntimeConfig();
	} catch (error) {
		logger.warn("failed to load SSH terminal runtime settings; using env/default fallback", error);
		return {
			wsHeartbeatIntervalMs: DEFAULT_WS_HEARTBEAT_INTERVAL_MS,
			sshKeepaliveIntervalMs: DEFAULT_SSH_KEEPALIVE_INTERVAL_MS,
			sshKeepaliveCountMax: DEFAULT_SSH_KEEPALIVE_COUNT_MAX,
			sshIdleTimeoutMs: LEGACY_WS_IDLE_TIMEOUT_MS,
		};
	}
}

/**
 * How long a socket may go without answering pings before it is treated as
 * dead. One missed pong is routine on mobile and CDN-proxied links (a network
 * switch, a backgrounded tab, a congested uplink); terminating on the first
 * miss dropped healthy shells mid-command. Tolerate several intervals.
 */
export function wsHeartbeatToleranceMs(intervalMs: number): number {
	return Math.max(4 * intervalMs, 120_000);
}

function startWsHeartbeat(intervalMs: number) {
	if (wsHeartbeatTimer) clearInterval(wsHeartbeatTimer);
	const toleranceMs = wsHeartbeatToleranceMs(intervalMs);
	wsHeartbeatTimer = setInterval(() => {
		const now = Date.now();
		for (const client of wss.clients) {
			if (client.readyState !== WebSocket.OPEN) continue;
			if (now - (wsLastPongAt.get(client) ?? now) > toleranceMs) {
				logger.warn("terminating unresponsive SSH WebSocket client");
				client.terminate();
				continue;
			}
			client.ping();
			syncQueuedBytes(client);
		}
	}, intervalMs);
	wsHeartbeatTimer.unref();
}

void getSshTerminalRuntimeConfigWithFallback().then((config) => startWsHeartbeat(config.wsHeartbeatIntervalMs));

function resolveSshSessionToken(req: import("http").IncomingMessage): string | null {
	const base = getSessionCookieName();
	const fromCookie =
		(!base.startsWith("__Host-") ? readCookieFromHeader(req.headers.cookie, `__Host-${base}`) : null) ??
		readCookieFromHeader(req.headers.cookie, base);
	return fromCookie && fromCookie.trim() ? fromCookie.trim() : null;
}

async function withAuthorizationDeadline<T>(operation: PromiseLike<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error("SSH authorization deadline exceeded")), 5_000);
		})]);
	} finally { clearTimeout(timer); }
}

/** The session-cookie digest (and verified userId once authenticated) each socket presented. */
const socketSessionHashes = new Map<WebSocket, { tokenHash: string; userId?: string }>();

/**
 * A session cookie was signed out on its device (see lib/ws/session-signout):
 * end the shells it opened or last continued — a keep-alive shell waiting
 * detached included, which would otherwise outlive the sign-out by
 * SSH_WS_DETACH_TTL_MS with nobody able to see it — and close its sockets,
 * those still being authorized too. The account's other sessions keep theirs.
 */
export function endSignedOutTerminalSessions(tokenHash: string, userId?: string) {
	const signoutAll = tokenHash === ALL_SESSIONS_TOKEN_HASH;
	endSignedOutShells(tokenHash, userId, signoutAll);
	for (const [ws, entry] of [...socketSessionHashes]) {
		const matches = signoutAll ? (userId !== undefined && entry.userId === userId) : entry.tokenHash === tokenHash;
		if (!matches || ws.readyState !== WebSocket.OPEN) continue;
		recordWsEvent("ssh", "reject");
		closeSocket(ws, 1008, "Session signed out");
	}
}
onSessionSignout((userId, tokenHash) => endSignedOutTerminalSessions(tokenHash, userId));

/** Keep audit attribution bound to the account and customer that opened the shell. */
function terminalAudit(userId: string, serverId: string, teamId: string | null): ShellRequest["audit"] {
	const actions = {
		connected: "server.ssh.connected",
		closed: "server.ssh.closed",
		failed: "server.ssh.failed",
	};
	return (event, detail) => {
		const action = actions[event];
		return auditUserAction(userId, action, { serverId, ...detail }, undefined, teamId);
	};
}

/** The cookie carries this hub's signature and has not expired: no query, so it runs before a pre-auth place is taken. */
function hasSignedSessionCookie(token: string): boolean {
	return (sessionTokenExpiresAt(token) ?? 0) > Date.now();
}

wss.on("connection", async (ws, req) => {
	recordWsEvent("ssh", "open");
	setWsActive("ssh", wss.clients.size);
	wsLastPongAt.set(ws, Date.now());
	trackSocketQueue(ws);
	const locale = terminalPageLocale(req);
	/** A notice for this socket, in its page's language. */
	const say = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
	const flushEarlyMessages = bufferEarlyMessages(ws);
	ws.on("pong", () => {
		wsLastPongAt.set(ws, Date.now());
	});
	ws.on("close", () => {
		wsLastPongAt.delete(ws);
		socketSessionHashes.delete(ws);
		recordWsEvent("ssh", "close");
		setWsActive("ssh", wss.clients.size);
	});
	ws.on("error", () => {
		recordWsEvent("ssh", "error");
	});

	const reject = (data: string, fatal = true) => {
		sendSshFrame(ws, { type: "error", data, ...(fatal ? { fatal: true } : {}) });
		closeSocket(ws);
	};
	if (!isOriginAllowed(req)) {
		recordWsEvent("ssh", "reject");
		return reject(say("backend.sshTerminal.originNotAllowed"));
	}

	// The request target is untrusted, including the Host header.
	const url = new URL(req.url || "/", "http://localhost");
	const serverId = url.searchParams.get("serverId");
	const handshake = url.searchParams.get("handshake");
	const token = resolveSshSessionToken(req);

	if (!serverId || !token || !handshake) {
		return reject(say("backend.sshTerminal.missingParams"));
	}

	// Signatures first, synchronously: a client without this hub's signed session cookie (and, with a secret
	// configured, a handshake minted for this cookie, server and origin) never takes one of the few unauthenticated
	// places, so it cannot keep real browsers out of them by opening sockets it cannot authenticate.
	if (!hasSignedSessionCookie(token)) {
		recordWsEvent("ssh", "reject");
		return reject(say("backend.sshTerminal.authFailed"));
	}
	const handshakePayload = SSH_WS_SECRET
		? verifySshWsHandshakeToken(handshake, { serverId, origin: (req.headers.origin || "").trim(), sessionId: token, secret: SSH_WS_SECRET })
		: null;
	if (SSH_WS_SECRET && !handshakePayload) {
		recordWsEvent("ssh", "reject");
		return reject(say("backend.sshTerminal.handshakeTokenInvalid"), false);
	}

	const admit = reservePreAuthSlot(ws, req);
	if (!admit) {
		refuseForCapacity(ws, "Too many connections", gatewayCopy("shell.terminal.gatewayFull", locale), true);
		return;
	}
	const tokenHash = sessionTokenHash(token);
	socketSessionHashes.set(ws, { tokenHash });

	let session: SessionPayload;
	try {
		session = await withAuthorizationDeadline(verifySessionToken(token));
	} catch {
		return reject(say("backend.sshTerminal.authFailed"));
	}
	if (ws.readyState !== WebSocket.OPEN) return;
	const trackedSocket = socketSessionHashes.get(ws);
	if (trackedSocket) {
		trackedSocket.userId = session.userId;
	}

	if (!canUseSshTerminal(session)) {
		return reject(say("backend.sshTerminal.permissionDenied"));
	}

	if (ws.readyState !== WebSocket.OPEN) return;
	if (!admit()) {
		refuseForCapacity(ws, "Terminal capacity reached", gatewayCopy("shell.terminal.gatewayFull", locale), true);
		return;
	}

	// The handshake's signature was checked before the pre-auth place; who it was minted for needs the session.
	if (handshakePayload && handshakePayload.userId !== session.userId) {
		return reject(say("backend.sshTerminal.handshakeTokenInvalid"), false);
	}

	let connParams: TerminalConnParams;
	try {
		connParams = await withAuthorizationDeadline(resolveServerConnection(serverId, session));
	} catch (error) {
		logger.error("failed to resolve SSH connection", error, { serverId, userId: session.userId });
		return reject(say("backend.sshTerminal.connectionInfoDecryptFailed"));
	}
	if (!connParams) {
		return reject(say("backend.sshTerminal.connectionInfoMissing"));
	}

	const terminalRuntimeConfig = await getSshTerminalRuntimeConfigWithFallback();
	const endpointHash = terminalEndpointHash(connParams);
	return attachTerminal(ws, {
		locale,
		url,
		userId: session.userId,
		serverId,
		tokenHash,
		endpointHash,
		idleTimeoutMs: terminalRuntimeConfig.sshIdleTimeoutMs ?? 0,
		audit: terminalAudit(session.userId, serverId, connParams.teamId),
		ssh: {
			hostKeySha256: connParams.hostKeySha256,
			buildConfig: onHostKey => buildTerminalSshConfig(connParams, terminalRuntimeConfig, onHostKey),
		},
		flushEarlyMessages,
		async revalidate() {
			let current: Awaited<ReturnType<typeof verifySessionToken>>;
			try {
				current = await verifySessionToken(token);
			} catch (error) {
				// An invalid, expired or revoked session is a verdict; a database error is not.
				throw error instanceof AuthError ? new TerminalAccessRefused() : error;
			}
			if (current.userId !== session.userId || current.currentTeamId !== session.currentTeamId || !canUseSshTerminal(current)) throw new TerminalAccessRefused();
			const endpoint = await resolveServerConnection(serverId, current, { skipDnsPin: true });
			if (!endpoint || terminalEndpointHash(endpoint) !== endpointHash) throw new TerminalAccessRefused();
		},
	});
});

startGateway(() => {
	if (wsHeartbeatTimer) clearInterval(wsHeartbeatTimer);
});
