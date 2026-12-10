/**
 * WebSocket-to-SSH proxy server
 * Runs on port 3001 alongside the Next.js app on port 3000.
 * Clients connect with: ws://host:3001/ssh?serverId=xxx&handshake=xxx
 * Session auth uses the HttpOnly cookie; only the short-lived handshake is in the URL.
 */

// First: shared service code hands BigInt columns to JSON.stringify, which throws without this patch.
import "@/lib/bigint-patch";

import { setupRdpWebSocket } from "@/lib/rdp/ws";
import { mayScrapeGateway } from "./lib/monitoring/gateway-metrics";
import { createServer } from "http";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { Client } from "ssh2";
import { prisma } from "@/lib/db";
import { auditUserAction } from "@/lib/audit/service";
import { config } from "@/lib/config/env";
import { decryptServerPassword, decryptSshPrivateKey, decryptSshKeyPassphrase } from "@/lib/ssh/ssh-key-crypto";
import { createVerifiedSshConfig, resolvePinnedCustomerSshHost } from "@/lib/ssh/client";
import { isHostKeyRejection } from "@/lib/ssh/host-key-error";
import { closeSocket } from "@/lib/ws/close-socket";
import { PreAuthLimiter, upgradeClientAddress } from "@/lib/ws/pre-auth-limiter";
import { getNotificationBus } from "@/lib/ws/notification-bus";
import { ALL_SESSIONS_TOKEN_HASH, deliverSessionSignout, onSessionSignout, sessionTokenHash } from "@/lib/ws/session-signout";
import { rateLimitIpKey } from "@/lib/rate-limit";

import { type RoleKey } from "./lib/auth/rbac";
import { canUseSshTerminal } from "./lib/auth/ssh-access";
import { serverTeamWhere } from "./lib/auth/team-scope";
import { closeTerminalRegistry, registerTerminalSession } from "./lib/server/terminal-handover";
import { resolveStorageSshPort } from "./lib/storage/ssh-credentials";
import { getSessionCookieName, sessionTokenExpiresAt, verifySessionToken } from "./lib/auth/session";
import { AuthError } from "./lib/errors";
import { createLogger } from "./lib/logging";
import { backgroundCopyLocale } from "./lib/i18n/api-copy";
import { startBackgroundCopyLocaleSync } from "./lib/i18n/background-locale";
import { interpolate, type Locale } from "./lib/i18n/core";
import { en as shellCopyEn, zh as shellCopyZh } from "./lib/i18n/dictionaries/shell";
import { t } from "./lib/i18n/service-translations";
import { parseTcpPort } from "./lib/runtime/listen-port";
import { verifySshWsHandshakeToken } from "./lib/auth/ssh-ws-token";
import { getSshTerminalRuntimeConfig } from "./lib/runtime-settings/service";
import {
	getWsSnapshot,
	recordWsEvent,
	setWsActive,
} from "./lib/monitoring/runtime-metrics";

const logger = createLogger("ssh-ws-proxy");

export function loadSshWsRuntimeEnv(cwd = process.cwd()) {
	if (process.env.VCONTROLHUB_RUNTIME_ENV_LOADED === "true") {
		const required = ["DATABASE_URL", "AUTH_SESSION_SECRET", "ENCRYPTION_KEY", "SSH_WS_SECRET"];
		const missing = required.filter((key) => !process.env[key]?.trim());
		if (missing.length) throw new Error(`Injected gateway environment is incomplete: ${missing.join(", ")}`);
		return;
	}
	for (const filename of [".env.runtime", ".env.local", ".env"]) {
		const filePath = resolve(cwd, filename);
		if (!existsSync(filePath)) continue;

		for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
			if (!match) continue;
			const [, key, rawValue] = match;
			if (!key || process.env[key] !== undefined) continue;
			process.env[key] = rawValue!.trim().replace(/^['\"]|['\"]$/g, "");
		}
	}
}

loadSshWsRuntimeEnv();

// ── Config ──────────────────────────────────────────────────────────

export function resolveSshWsListenConfig(env: Partial<NodeJS.ProcessEnv> = process.env) {
	const host = env.SSH_WS_HOST?.trim() || "127.0.0.1";
	const port = parseTcpPort(env.SSH_WS_PORT, 3001, "SSH_WS_PORT");

	return { host, port };
}

const { host: HOST, port: PORT } = resolveSshWsListenConfig();

// ── SSH_WS_SECRET validation ───────────────────────────────────────

export function requireSshWsSecret(env: Partial<NodeJS.ProcessEnv> = process.env): string | undefined {
	// Trimmed exactly as config.ssh.wsSecret is, which the web tier signs handshakes and forwarded peers with.
	const secret = env.SSH_WS_SECRET?.trim() || undefined;
	const nodeEnv = env.NODE_ENV?.trim() || "development";

	if (!secret) {
		if (nodeEnv === "production") {
			throw new Error("SSH_WS_SECRET must be set in production");
		}
		logger.warn(
			"⚠ SSH_WS_SECRET is not set — skipping WS secret validation (development only). " +
			"Set SSH_WS_SECRET before deploying to production.",
		);
	}

	return secret;
}

const SSH_WS_SECRET = requireSshWsSecret();

// ── Prisma (matching the main app's initialization) ─────────────────
// ── Session verification ────────────────────────────────────────────

type SessionPayload = {
	userId: string;
	username: string;
	roles: RoleKey[];
	mustChangePassword: boolean;
	currentTeamId: string | null;
};

// ── Resolve server SSH connection ───────────────────────────────────

/**
 * `team:manage` may connect to any server; others only own team + legacy null.
 * Resolved through `sessionHasPermission` so a direct per-user `team:manage`
 * grant counts here exactly as it does on the HTTP surface — the static role
 * map alone would silently deny a delegated platform manager a terminal.
 */
export async function resolveServerConnection(
	serverId: string,
	session: SessionPayload,
	options: { skipDnsPin?: boolean } = {},
) {
	// Server rows are security roots: a null teamId is quarantined legacy data,
	// NOT an implicit shared VPS. This must match `serverTeamWhere()` /
	// `assertServerTeamAccess()` — the HTTP surface already restricts unassigned
	// servers to `team:manage`, so accepting them here would let any user with
	// `server:ssh` open a root shell on a legacy VPS the web UI hides from them.
	const srv = await prisma.server.findFirst({
	where: {
	 id: serverId,
	 ...serverTeamWhere(session, "connect"),
	},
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
	 sshKey: { select: { teamId: true, privateKey: true, passphrase: true } },
	},
	});
	if (!srv || !srv.enabled) return null;
	const connectHost =
		srv.origin === "CUSTOMER" && !options.skipDnsPin
			? await resolvePinnedCustomerSshHost(srv.host)
			: undefined;

	if (srv.operatingSystem === "WINDOWS") {
	// Windows terminals ride the OpenSSH Server captured by the cloud-storage
	// binding: the SFTP port/username/host-key live on the bound StorageNode
	// (server.port is the RDP port), and the SFTP password on the server row.
	// Without a binding there is no SSH endpoint to open a shell on.
	const sftpNode = await prisma.storageNode.findUnique({
	 where: { serverId: srv.id },
	 select: { host: true, port: true, username: true, hostKeySha256: true },
	});
	if (!sftpNode || !srv.password || !sftpNode.username) return null;
	const pin = sftpNode.hostKeySha256 ?? srv.hostKeySha256;
	if (!pin || (srv.hostKeySha256 && srv.hostKeySha256 !== pin) ||
	  (sftpNode.host != null && sftpNode.host.toLowerCase() !== srv.host.toLowerCase())) return null;
	// The second lookup verifies the parent and the binding as one snapshot before decrypting.
	// Legacy OpenSSH profiles store their only verified pin on the bound drive.
	const bound = await prisma.server.findFirst({
	 where: { id: srv.id, enabled: true, host: srv.host, teamId: srv.teamId, password: srv.password,
	  hostKeySha256: srv.hostKeySha256, storageNode: { is: { serverId: srv.id, driver: "SFTP", teamId: srv.teamId,
	    host: sftpNode.host ?? null, port: sftpNode.port, username: sftpNode.username, hostKeySha256: sftpNode.hostKeySha256 } } },
	 select: { id: true },
	});
	if (!bound) return null;
	return {
	 teamId: srv.teamId,
	 host: srv.host,
	 ...(connectHost ? { connectHost } : {}),
	 port: resolveStorageSshPort({ port: sftpNode.port, server: srv }),
	 username: sftpNode.username,
	 connectionType: "PASSWORD",
	 hostKeySha256: pin,
	 privateKey: undefined,
	 passphrase: undefined,
	 password: decryptServerPassword(srv.password ?? ""),
	};
	}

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

// ── Terminal SSH config ─────────────────────────────────────────────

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

/**
 * Translate a terminal handshake failure for the browser. Host-key
 * verification failures (an unpinned or changed host key rejected by the
 * enforced pin) get an actionable message that tells the operator to pin the
 * fingerprint first; anything else keeps the raw ssh2 detail.
 */
export function describeTerminalSshError(err: Error, hostKey?: { pinned?: string | null; presented?: string | null }, locale?: Locale): string {
	const say = (key: string, vars?: Record<string, string | number>) => (locale ? t(key, locale, vars) : t(key, vars));
	if (isHostKeyRejection(err)) {
		// A pinned key that differs is something else than one never pinned: the host was reinstalled, or
		// someone is in the middle.
		if (hostKey?.pinned && hostKey.presented) {
			return say("backend.ssh.hostKeyChanged", { expected: hostKey.pinned, actual: hostKey.presented });
		}
		return say("backend.ssh.hostKeyNotPinned");
	}
	return say("backend.sshTerminal.connectionError", { message: err.message });
}

/**
 * Failures a retry cannot fix — the host key is not pinned or changed, the
 * target rejects the stored credentials. The browser then waits for the user
 * instead of reconnecting on its own; network errors stay retryable.
 */
/** Re-authorization reached a verdict: the account may no longer use this terminal. */
class TerminalAccessRefused extends Error {
	constructor() { super("SSH terminal access refused"); }
}

export function isPermanentTerminalSshError(err: Error): boolean {
	return isHostKeyRejection(err) || /all configured authentication methods failed|authentication failed/i.test(err.message);
}

// ── WebSocket server ────────────────────────────────────────────────

const MAX_WS_CONNECTIONS = config.ssh.wsMaxConnections;
// Legacy env fallback only: when the runtime-settings DB read fails at boot,
// the old SSH_WS_IDLE_TIMEOUT_MS behavior keeps the reaper bounded.
const LEGACY_WS_IDLE_TIMEOUT_MS = config.ssh.wsIdleTimeoutMs;
const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = config.ssh.wsHeartbeatIntervalMs;
const DEFAULT_SSH_KEEPALIVE_INTERVAL_MS = config.ssh.keepaliveIntervalMs;
const DEFAULT_SSH_KEEPALIVE_COUNT_MAX = config.ssh.keepaliveCountMax;
/** Last pong (or connect) time per socket; see startWsHeartbeat. */
const wsLastPongAt = new WeakMap<WebSocket, number>();
let wsHeartbeatTimer: NodeJS.Timeout | null = null;
let sshWss: WebSocketServer | null = null;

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
		if (!sshWss) return;
		const now = Date.now();
		for (const client of sshWss.clients) {
			if (client.readyState !== WebSocket.OPEN) continue;
			if (now - (wsLastPongAt.get(client) ?? now) > toleranceMs) {
				logger.warn("terminating unresponsive SSH WebSocket client");
				client.terminate();
				continue;
			}
			client.ping();
		}
	}, intervalMs);
	wsHeartbeatTimer.unref();
}

/**
 * Parse only the pathname of an incoming request URL, anchored to a fixed
 * base. A malformed request-target (or a hostile `Host` header, when the
 * caller is tempted to use it as the base) must not be able to make the URL
 * constructor throw inside a request/upgrade listener: Node does not catch
 * handler exceptions, so the throw would reach the process level and kill the
 * proxy from a single unauthenticated packet. Returns null for unparseable
 * targets so callers can answer 400 and drop the socket.
 */
export function parseSshWsRequestPath(rawUrl: string | undefined): string | null {
	try {
		return new URL(rawUrl || "/", "http://localhost").pathname;
	} catch {
		return null;
	}
}

const server = createServer((req, res) => {
	const pathname = parseSshWsRequestPath(req.url);
	if (pathname === null) {
		res.writeHead(400);
		res.end();
		return;
	}
	// Local-only observability scrape endpoint for the main app.
	if (req.method === "GET" && pathname === "/metrics") {
		if (!mayScrapeGateway(req.headers.authorization, SSH_WS_SECRET)) {
			res.writeHead(401, { "Cache-Control": "no-store" });
			res.end();
			return;
		}
		const active = sshWss?.clients.size ?? 0;
		setWsActive("ssh", active);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ websocket: getWsSnapshot().ssh, activeClients: active }));
		return;
	}
	res.writeHead(204);
	res.end();
});

const closeRdp = setupRdpWebSocket(server);
const SSH_AUTH_REVALIDATION_MS = 30_000;
const SSH_MAX_MESSAGE_BYTES = 64 * 1024;
const SSH_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const SSH_MAX_TOTAL_QUEUED_BYTES = 32 * 1024 * 1024;
let pendingSshInputBytes = 0;
const activeSshConnectionsByUser = new Map<string, number>();
/**
 * Sockets whose session has been verified: only these count against the terminal limits. A socket that has
 * not authenticated yet (every upgrade starts as one) is bounded apart, so anyone able to open sockets can
 * fill that small pool for a few seconds but never the terminals' places.
 */
const authenticatedSockets = new Set<WebSocket>();
// Generous: a person restoring a dozen terminals after a network blip opens them all at once, and each is unauthenticated
// for a few milliseconds. The pool only has to be small compared with what a script can hold for ten seconds.
const MAX_PRE_AUTH_SOCKETS = 64;
const MAX_PRE_AUTH_PER_ADDRESS = 16;
const preAuthSockets = new PreAuthLimiter(MAX_PRE_AUTH_SOCKETS, MAX_PRE_AUTH_PER_ADDRESS);
/** A socket still unauthenticated after this long is dropped. */
/** Messages kept for a socket whose session is still being verified; more than this is not a browser opening a shell. */
const EARLY_MESSAGE_BUFFER = 16;
const PRE_AUTH_WINDOW_MS = 10_000;
/** Terminals open at once in this process (all users). */
const TERMINAL_CAPACITY = 64;
/** Terminals one account may have open at once. */
const SSH_MAX_TERMINALS_PER_USER = 8;

/**
 * The gateway's own notices (capacity, restart): kept with the browser's shell copy, worded for the page
 * the socket came from.
 */
type GatewayCopyKey = "shell.terminal.gatewayFull" | "shell.terminal.userLimit" | "shell.terminal.resumePending" | "shell.terminal.gatewayRestarting";
function gatewayCopy(key: GatewayCopyKey, locale: Locale, vars?: Record<string, string | number>): string {
	return interpolate((locale === "en" ? shellCopyEn : shellCopyZh)[key] ?? key, vars);
}

/**
 * Refuse a socket for capacity: "try again later" (1013), with the reason in words first. Closed bare, the
 * terminal showed a generic "connection failed" for a full gateway, a full set of the account's terminals and
 * a resume already in progress alike. `fatal`: retrying on its own cannot help, the user decides.
 */
function refuseForCapacity(ws: WebSocket, closeReason: string, message: string, fatal: boolean) {
	if (ws.readyState === WebSocket.OPEN) {
		try {
			ws.send(JSON.stringify({ type: "error", data: message, ...(fatal ? { fatal: true } : {}) }));
		} catch { /* closing anyway */ }
	}
	closeSocket(ws, 1013, closeReason);
}
/** The browser probes once per heartbeat interval; a client pinging faster than this is not a browser. */
const SSH_MAX_PINGS_PER_SECOND = 20;
async function withAuthorizationDeadline<T>(operation: PromiseLike<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error("SSH authorization deadline exceeded")), 5_000);
		})]);
	} finally { clearTimeout(timer); }
}

const wss = new WebSocketServer({
	noServer: true,
	maxPayload: SSH_MAX_MESSAGE_BYTES,
	perMessageDeflate: false,
	verifyClient(info, callback) {
		if (!isOriginAllowed(info.req)) {
			recordWsEvent("ssh", "reject");
			callback(false, 403, "Origin not allowed");
			return;
		}
		// Connection limits — prevent resource exhaustion. Unauthenticated sockets are counted apart: sharing the
		// terminal limit, they would let anyone who can open sockets lock every user out of new terminals.
		if (authenticatedSockets.size >= MAX_WS_CONNECTIONS || preAuthSockets.size >= MAX_PRE_AUTH_SOCKETS) {
			recordWsEvent("ssh", "reject");
			callback(false, 503, "Too many connections");
			return;
		}
		callback(true);
	},
});
server.on("upgrade", (req, socket, head) => {
	const path = parseSshWsRequestPath(req.url);
	if (path === null) { socket.destroy(); return; }
	if (path === "/ssh") wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
	else if (path !== "/rdp") socket.destroy();
});
sshWss = wss;

void getSshTerminalRuntimeConfigWithFallback().then((config) => startWsHeartbeat(config.wsHeartbeatIntervalMs));

// ── Origin validation (WebSocket CSRF protection) ──────────────────

const ALLOWED_ORIGINS = config.ssh.wsAllowedOrigins.map((s) => s.trim().toLowerCase()).filter(Boolean);

function isOriginAllowed(req: import("http").IncomingMessage): boolean {
	if (ALLOWED_ORIGINS.length === 0) {
		// Strict: reject connections when no origins are configured.
		// This prevents WebSocket CSRF when SSH_WS_ALLOWED_ORIGINS is missing.
		logger.error("SSH_WS_ALLOWED_ORIGINS is not configured — rejecting WebSocket connection. Set this env var to allow connections.");
		return false;
	}
	const origin = (req.headers.origin || "").trim().toLowerCase();
	if (!origin) return false; // browser WebSocket always sends Origin
	return ALLOWED_ORIGINS.includes(origin);
}


function extractCookie(cookieHeader: string | undefined, name: string): string | null {
	if (!cookieHeader) return null;
	const prefix = `${name}=`;
	for (const part of cookieHeader.split(";")) {
		const trimmed = part.trim();
		if (!trimmed.startsWith(prefix)) continue;
		try {
			return decodeURIComponent(trimmed.slice(prefix.length));
		} catch {
			return trimmed.slice(prefix.length);
		}
	}
	return null;
}

/**
 * Resolve the session token from the HttpOnly session cookie only.
 *
 * The session JWT is long-lived and grants full app access, so it must never
 * travel in the URL query string (leaks into proxy/access logs, browser
 * history, Referer). The browser client sends only serverId + handshake in the
 * query and relies on the same-origin cookie for auth, so a query fallback is
 * dead weight and a liability — removed.
 */
function resolveSshSessionToken(req: import("http").IncomingMessage): string | null {
	const base = getSessionCookieName();
	const fromCookie =
		(!base.startsWith("__Host-") ? extractCookie(req.headers.cookie, `__Host-${base}`) : null) ??
		extractCookie(req.headers.cookie, base);
	return fromCookie && fromCookie.trim() ? fromCookie.trim() : null;
}

/**
 * The language of the page that opened this socket, chosen as the page
 * chooses it: its language cookie, else the platform default (which this
 * process keeps in step, see startBackgroundCopyLocaleSync). The terminal
 * shows the gateway's notices as they arrive, and they were Chinese for
 * every page.
 */
function terminalPageLocale(req: import("http").IncomingMessage): Locale {
	const chosen = extractCookie(req.headers.cookie, "vps-locale");
	return chosen === "en" || chosen === "zh" ? chosen : backgroundCopyLocale() ?? "zh";
}

// ── Detachable shell sessions ──────────────────────────────────────
//
// A browser connection drops far more often than the shell behind it has any
// reason to die: phones lock their screen, Wi-Fi hands over to mobile data, a
// laptop sleeps, a CDN or an intercontinental link silently loses the socket.
// A terminal that opted in (`keepAlive=1` in the WebSocket URL) keeps its
// shell for SSH_WS_DETACH_TTL_MS after the drop, and every such shell keeps
// its most recent output with absolute byte offsets. A new WebSocket carrying
// `resume=<id>` (and `offset=<bytes it has>`) from the same account on the same
// server and endpoint continues the shell exactly where that browser's output
// stopped. The previous socket may still look open here — a silent network
// drop leaves it half-open until the heartbeat gives up minutes later — so a
// resume takes the shell over from it instead of opening a second shell.
// Programs keep running meanwhile. Without the opt-in the shell ends with the
// WebSocket, exactly as before.

const SSH_DETACH_TTL_MS = Math.max(0, config.ssh.wsDetachTtlMs);
/** Recent output each resumable shell keeps for a reconnect. */
const SSH_OUTPUT_HISTORY_BYTES = 256 * 1024;
const SSH_MAX_DETACHED_SESSIONS = 32;
const SSH_MAX_DETACHED_PER_USER = 4;
/** A replaced socket that does not finish its close handshake is cut after this. */
const SSH_REPLACED_SOCKET_GRACE_MS = 5_000;
/** Close code of a socket whose shell another connection of the same browser continued. */
export const SSH_CLOSE_REPLACED = 4001;
/** The attached socket is backed up: pause the shell's output until it drains. */
const SSH_PAUSE_QUEUED_BYTES = 1024 * 1024;
const SSH_RESUME_QUEUED_BYTES = 256 * 1024;
/** No `output-ack` for this long while paused: assume the acks are lost and let the shell go on. */
const SSH_OUTPUT_ACK_STALL_MS = 30_000;

type ShellAttachment = {
	ws: WebSocket;
	/** The language of the page behind this socket. */
	locale: Locale;
	sendOutput: (data: Buffer) => void;
	/** Tell the browser the shell is gone (`closed`, with why) and close the socket. */
	notifyClosed: (message: string, reason: ShellEndReason) => void;
	/** Refuse to go on (`error`) and close the socket; `fatal` when a retry cannot help. */
	fail: (message: string, options?: { code?: number; fatal?: boolean }) => void;
	/** Another connection continues the shell: let go without ending or detaching it. */
	replace: () => void;
};

/**
 * Why a shell ended, as the browser needs it: `exit` (the shell or its
 * login exited) and `idle` (reaped after inactivity) are deliberate, so the
 * browser waits for the user; `lost` (the SSH connection dropped) is retried.
 */
type ShellEndReason = "exit" | "idle" | "lost";

/**
 * Why a shell ended, before it is put into words: a shell outlives the socket
 * that opened it, so the notice is worded for whichever page is attached when
 * it ends, and once more, in the platform's language, for the audit log.
 * `auditReason`: why it closed, in its `server.ssh.closed` row (a gateway shutdown says so).
 */
type ShellNotice = { key: string; vars?: Record<string, string | number>; auditReason?: string };

type ShellSession = {
	releaseRegistration?: () => void;
	id: string;
	userId: string;
	/**
	 * Digest of the sign-in whose cookie opened the shell, or last continued it
	 * (see sessionTokenHash; a customer-switched copy of that cookie shares it):
	 * signing that sign-in out ends the shell, kept or not.
	 */
	sessionTokenHash: string;
	serverId: string;
	endpointHash: string;
	teamId: string | null;
	generation: number;
	claiming: boolean;
	authorizationTimer?: NodeJS.Timeout;
	sshClient: Client;
	stream: import("ssh2").ClientChannel | undefined;
	/**
	 * Latest grid size the browser asked for. The browser sends it as soon as
	 * the socket opens — before SSH authentication finished and the shell
	 * exists — so it is kept here and used to open the PTY, instead of the
	 * shell starting at ssh2's default 80×24 while the browser shows another
	 * grid (remote output then wraps and scrolls in the wrong places).
	 */
	window: { rows: number; cols: number } | null;
	/** Opted in to surviving a dropped socket; only such shells keep history. */
	keepAlive: boolean;
	attachment: ShellAttachment | null;
	/** Recent output, oldest first; `historyStart` is the offset of its first byte. */
	history: Buffer[];
	historyBytes: number;
	historyStart: number;
	/** Offset after the last output byte: everything the shell printed so far. */
	outputEnd: number;
	/** Output offset when the last browser went away (replay for clients that send no offset). */
	detachedAt: number | null;
	/** Output is paused because the attached socket was backed up. */
	paused: boolean;
	/** Exit status reported by the remote shell, when it reported one. */
	exit: { code: number | null; signal: string | null } | null;
	detachTimer: NodeJS.Timeout | undefined;
	idleTimer: NodeJS.Timeout | undefined;
	idleTimeoutMs: number;
	ended: boolean;
	/** A failure before the shell opened was already audited, with its reason. */
	failureAudited: boolean;
};

/** Shells a reconnect may continue (keep-alive, not ended), attached or not. */
const resumableSessions = new Map<string, ShellSession>();
/** Every shell not ended yet, kept or not, attached or not. */
const liveShells = new Set<ShellSession>();
/** The session-cookie digest (and verified userId once authenticated) each socket presented. */
const socketSessionHashes = new Map<WebSocket, { tokenHash: string; userId?: string }>();
/** Of those, the ones no browser is attached to; they count against the caps. */
const detachedSessions = new Map<string, ShellSession>();
const detachedSessionsByUser = new Map<string, number>();

function adjustDetachedCount(userId: string, delta: number) {
	const next = (detachedSessionsByUser.get(userId) ?? 0) + delta;
	if (next <= 0) detachedSessionsByUser.delete(userId);
	else detachedSessionsByUser.set(userId, next);
}

function setShellPaused(session: ShellSession, paused: boolean) {
	if (session.paused === paused) return;
	session.paused = paused;
	if (paused) session.stream?.pause();
	else session.stream?.resume();
}

/** Audit writes still in flight: a graceful shutdown waits for them before it closes the database. */
const pendingTerminalAudits = new Set<Promise<void>>();

/**
 * Terminal sessions in the audit log, as RDP sessions are: who opened a shell
 * on which server, and when it ended or why it could not open. Interactive
 * shells left no trace there at all.
 */
async function auditTerminal(session: ShellSession, action: "server.ssh.connected" | "server.ssh.closed" | "server.ssh.failed", detail: Record<string, string> = {}) {
	const write = auditUserAction(session.userId, action, { serverId: session.serverId, ...detail }, undefined, session.teamId);
	pendingTerminalAudits.add(write);
	try {
		await write;
	} finally {
		pendingTerminalAudits.delete(write);
	}
}

function auditTerminalFailure(session: ShellSession, message: string) {
	if (session.stream || session.ended || session.failureAudited) return;
	session.failureAudited = true;
	void auditTerminal(session, "server.ssh.failed", { message }).catch(() => undefined);
}

/** A notice in words: the gateway's own (capacity, restart) are kept with the shell copy, the rest with the services'. */
function noticeText(notice: ShellNotice, locale: Locale): string {
	return notice.key.startsWith("shell.terminal.")
		? gatewayCopy(notice.key as GatewayCopyKey, locale, notice.vars)
		: t(notice.key, locale, notice.vars);
}

/** Close the shell and its SSH connection; the attached browser, if any, learns why. */
function endShellSession(session: ShellSession, notice?: ShellNotice, reason: ShellEndReason = "lost") {
	if (session.ended) return;
	if (session.stream) void auditTerminal(session, "server.ssh.closed", notice?.auditReason ? { reason: notice.auditReason } : {}).catch(() => undefined);
	else if (!session.failureAudited) void auditTerminal(session, "server.ssh.failed", notice ? { message: noticeText(notice, backgroundCopyLocale() ?? "zh") } : {}).catch(() => undefined);
	session.ended = true;
	liveShells.delete(session);
	clearInterval(session.authorizationTimer);
	if (session.detachTimer) clearTimeout(session.detachTimer);
	if (session.idleTimer) clearTimeout(session.idleTimer);
	session.detachTimer = undefined;
	session.idleTimer = undefined;
	resumableSessions.delete(session.id);
	if (detachedSessions.delete(session.id)) adjustDetachedCount(session.userId, -1);
	session.history = [];
	session.historyBytes = 0;
	if (notice && session.attachment) session.attachment.notifyClosed(noticeText(notice, session.attachment.locale), reason);
	session.attachment = null;
	try { session.stream?.close(); } catch { /* already closed */ }
	try { session.sshClient.end(); } finally { session.releaseRegistration?.(); }
}

/** The browser went away: keep the shell for a reconnect when allowed, else end it. */
function detachShellSession(session: ShellSession) {
	session.claiming = false;
	session.attachment = null;
	if (session.ended) return;
	const roomLeft = detachedSessions.size < SSH_MAX_DETACHED_SESSIONS
		&& (detachedSessionsByUser.get(session.userId) ?? 0) < SSH_MAX_DETACHED_PER_USER;
	if (!session.keepAlive || SSH_DETACH_TTL_MS <= 0 || !session.stream || !roomLeft) {
		endShellSession(session);
		return;
	}
	session.detachedAt = session.outputEnd;
	// Nobody reads the socket any more: let the program go on, into the history.
	setShellPaused(session, false);
	if (!detachedSessions.has(session.id)) {
		detachedSessions.set(session.id, session);
		adjustDetachedCount(session.userId, 1);
	}
	if (session.detachTimer) clearTimeout(session.detachTimer);
	session.detachTimer = setTimeout(() => endShellSession(session), SSH_DETACH_TTL_MS);
	session.detachTimer.unref?.();
}

/**
 * Claim a shell for a reconnect; null when there is none to continue. A shell
 * that still has a socket attached is taken over from it: the same browser is
 * back, so that socket is a leftover of the drop.
 */
function claimShellSession(id: string, userId: string, serverId: string, endpointHash: string): ShellSession | null {
	const session = resumableSessions.get(id);
	if (!session || session.ended || session.userId !== userId || session.serverId !== serverId || session.endpointHash !== endpointHash) {
		return null;
	}
	session.claiming = true;
	session.generation++;
	session.attachment?.replace();
	session.attachment = null;
	if (detachedSessions.delete(id)) adjustDetachedCount(userId, -1);
	if (session.detachTimer) clearTimeout(session.detachTimer);
	session.detachTimer = undefined;
	return session;
}

/** Keep the shell's most recent output, bounded, with its absolute offsets. */
function recordShellOutput(session: ShellSession, data: Buffer) {
	session.outputEnd += data.length;
	if (!session.keepAlive) return;
	session.history.push(data);
	session.historyBytes += data.length;
	while (session.historyBytes > SSH_OUTPUT_HISTORY_BYTES) {
		const first = session.history[0]!;
		const excess = session.historyBytes - SSH_OUTPUT_HISTORY_BYTES;
		if (first.length <= excess) {
			session.history.shift();
			session.historyBytes -= first.length;
			session.historyStart += first.length;
		} else {
			session.history[0] = first.subarray(excess);
			session.historyBytes -= excess;
			session.historyStart += excess;
		}
	}
}

/**
 * Where the replay for a reconnect starts. A browser that reports how much
 * output it has (`offset`) continues exactly there while the history still
 * holds it; an older browser that does not continues from the moment the
 * shell lost its socket; a browser that has nothing (offset 0, a reloaded
 * page) gets all the history there is. `truncated` when output between what
 * the browser has and the oldest kept byte is gone.
 */
export function planShellReplay(
	history: { start: number; end: number },
	offset: number | null,
	detachedAt: number | null,
): { from: number; truncated: boolean } {
	const wanted = offset ?? detachedAt ?? history.end;
	if (wanted >= history.end) return { from: history.end, truncated: false };
	if (wanted >= history.start) return { from: wanted, truncated: false };
	return { from: history.start, truncated: true };
}

/** The history from `from` on, cut to a safe start when the beginning is missing. */
function shellReplay(session: ShellSession, offset: number | null): { from: number; data: Buffer; truncated: boolean } {
	const plan = planShellReplay({ start: session.historyStart, end: session.outputEnd }, offset, session.detachedAt);
	if (plan.from >= session.outputEnd) return { from: session.outputEnd, data: Buffer.alloc(0), truncated: false };
	let data = Buffer.concat(session.history).subarray(plan.from - session.historyStart);
	let from = plan.from;
	if (plan.truncated) {
		const cut = safeReplayStart(data);
		data = data.subarray(cut);
		from += cut;
	}
	return { from, data, truncated: plan.truncated };
}

/**
 * Where a replay may start when the oldest output was dropped: the cut fell at
 * an arbitrary byte, possibly inside an escape sequence or a multi-byte
 * character, which the browser would print as stray text (`[?1049h`). Start
 * after the first line break near the cut, else at the next escape sequence,
 * else at the next UTF-8 character boundary.
 */
export function safeReplayStart(data: Buffer): number {
	const window = data.subarray(0, Math.min(data.length, 4096));
	const lineBreak = window.indexOf(0x0a);
	if (lineBreak >= 0) return lineBreak + 1;
	const escape = window.indexOf(0x1b);
	if (escape >= 0) return escape;
	let index = 0;
	while (index < window.length && (window[index]! & 0xc0) === 0x80) index += 1;
	return index;
}

/** Output goes to the history (resumable shells) and to the attached browser. */
function deliverShellOutput(session: ShellSession, data: Buffer) {
	resetShellIdle(session);
	recordShellOutput(session, data);
	session.attachment?.sendOutput(data);
}

// Idle guard: unlike the ping/pong heartbeat (which only detects a dead
// transport), this reaps a *live but unattended* terminal — an open root
// shell left behind pins an SSH connection + PTY on the target and consumes a
// slot from the global cap. The clock resets on real activity in EITHER
// direction (client keystrokes/resize OR server output), so a user watching
// `tail -f` is never disconnected; only true silence trips it. The limit
// comes from runtime.sshIdleTimeoutSec (0 = never reap), the same setting
// the settings page shows — NOT the legacy env-only WS idle value. A detached
// shell is subject to it as well, so a forgotten terminal cannot outlive it.
function resetShellIdle(session: ShellSession) {
	if (session.idleTimeoutMs <= 0 || session.ended) return;
	if (session.idleTimer) clearTimeout(session.idleTimer);
	session.idleTimer = setTimeout(() => {
		endShellSession(session, { key: "backend.sshTerminal.idleClosed", vars: { minutes: session.idleTimeoutMs / 60_000 } }, "idle");
	}, session.idleTimeoutMs);
	session.idleTimer.unref?.();
}

function endAllDetachedSessions() {
	for (const session of [...detachedSessions.values()]) endShellSession(session);
}

/**
 * A graceful stop ends every shell, the attached ones too, and waits for their audit rows. Only detached shells
 * were ended before: an attached terminal just stopped with the process, so the audit log had its
 * `server.ssh.connected` and never a `server.ssh.closed`. Each browser is told the gateway is restarting and
 * reconnects on its own once it is back (`lost`).
 */
export async function endAllShellsForShutdown(): Promise<void> {
	for (const shell of [...liveShells]) {
		endShellSession(shell, { key: "shell.terminal.gatewayRestarting", auditReason: "gateway_shutdown" }, "lost");
	}
	await Promise.allSettled([...pendingTerminalAudits]);
}

/**
 * A session cookie was signed out on its device (see lib/ws/session-signout):
 * end the shells it opened or last continued — a keep-alive shell waiting
 * detached included, which would otherwise outlive the sign-out by
 * SSH_WS_DETACH_TTL_MS with nobody able to see it — and close its sockets,
 * those still being authorized too. The account's other sessions keep theirs.
 */
export function endSignedOutTerminalSessions(tokenHash: string, userId?: string) {
	const signoutAll = tokenHash === ALL_SESSIONS_TOKEN_HASH;
	for (const shell of [...liveShells]) {
		const matches = signoutAll ? (userId !== undefined && shell.userId === userId) : shell.sessionTokenHash === tokenHash;
		if (matches) endShellSession(shell, { key: "backend.sshTerminal.authFailed" }, "exit");
	}
	for (const [ws, entry] of [...socketSessionHashes]) {
		const matches = signoutAll ? (userId !== undefined && entry.userId === userId) : entry.tokenHash === tokenHash;
		if (!matches || ws.readyState !== WebSocket.OPEN) continue;
		recordWsEvent("ssh", "reject");
		closeSocket(ws, 1008, "Session signed out");
	}
}
onSessionSignout((userId, tokenHash) => endSignedOutTerminalSessions(tokenHash, userId));

/** The cookie carries this hub's signature and has not expired: no query, so it runs before a pre-auth place is taken. */
function hasSignedSessionCookie(token: string): boolean {
	return (sessionTokenExpiresAt(token) ?? 0) > Date.now();
}

wss.on("connection", async (ws, req) => {
	recordWsEvent("ssh", "open");
	setWsActive("ssh", wss.clients.size);
	wsLastPongAt.set(ws, Date.now());
	// What the browser sends as soon as its socket opens (its first resize) arrives while the session is still being
	// verified below; with no listener yet it was lost, and the shell opened at 80×24. Held until the listener is in
	// place; a few messages are all a client has reason to send before the shell is announced.
	const locale = terminalPageLocale(req);
	/** A notice for this socket, in its page's language. */
	const say = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
	const earlyMessages: Array<[Buffer | ArrayBuffer | Buffer[], boolean]> = [];
	const bufferEarlyMessage = (raw: Buffer | ArrayBuffer | Buffer[], binary: boolean) => {
		if (earlyMessages.length < EARLY_MESSAGE_BUFFER) earlyMessages.push([raw, binary]);
	};
	ws.on("message", bufferEarlyMessage);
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

	if (!isOriginAllowed(req)) {
		recordWsEvent("ssh", "reject");
		ws.send(JSON.stringify({ type: "error", data: say("backend.sshTerminal.originNotAllowed"), fatal: true }));
		closeSocket(ws);
		return;
	}

	// Fixed base — see the request handler above for why the Host header must
	// not feed the URL constructor here.
	const url = new URL(req.url || "/", "http://localhost");
	const serverId = url.searchParams.get("serverId");
	const handshake = url.searchParams.get("handshake");
	const token = resolveSshSessionToken(req);

	if (!serverId || !token || !handshake) {
		ws.send(JSON.stringify({ type: "error", data: say("backend.sshTerminal.missingParams"), fatal: true }));
		closeSocket(ws);
		return;
	}

	// Signatures first, synchronously: a client without this hub's signed session cookie (and, with a secret
	// configured, a handshake minted for this cookie, server and origin) never takes one of the few unauthenticated
	// places, so it cannot keep real browsers out of them by opening sockets it cannot authenticate.
	if (!hasSignedSessionCookie(token)) {
		recordWsEvent("ssh", "reject");
		ws.send(JSON.stringify({ type: "error", data: say("backend.sshTerminal.authFailed"), fatal: true }));
		closeSocket(ws);
		return;
	}
	const handshakePayload = SSH_WS_SECRET
		? verifySshWsHandshakeToken(handshake, { serverId, origin: (req.headers.origin || "").trim(), sessionId: token, secret: SSH_WS_SECRET })
		: null;
	if (SSH_WS_SECRET && !handshakePayload) {
		recordWsEvent("ssh", "reject");
		ws.send(JSON.stringify({ type: "error", data: say("backend.sshTerminal.handshakeTokenInvalid") }));
		closeSocket(ws);
		return;
	}

	// Until the session is verified this socket holds one of the few unauthenticated places, counted per client
	// address the way HTTP rate limits count it (an IPv6 client by its /64, which one host has to itself).
	const releasePreAuth = preAuthSockets.acquire(rateLimitIpKey(upgradeClientAddress(req)));
	if (!releasePreAuth) {
		refuseForCapacity(ws, "Too many connections", gatewayCopy("shell.terminal.gatewayFull", locale), true);
		return;
	}
	const preAuthTimer = setTimeout(() => ws.terminate(), PRE_AUTH_WINDOW_MS);
	preAuthTimer.unref?.();
	ws.once("close", () => { clearTimeout(preAuthTimer); releasePreAuth(); authenticatedSockets.delete(ws); });
	const tokenHash = sessionTokenHash(token);
	socketSessionHashes.set(ws, { tokenHash });

	let session: SessionPayload;
	try {
		session = await withAuthorizationDeadline(verifySessionToken(token));
	} catch {
		ws.send(JSON.stringify({ type: "error", data: say("backend.sshTerminal.authFailed"), fatal: true }));
		closeSocket(ws);
		return;
	}
	if (ws.readyState !== WebSocket.OPEN) return;
	const trackedSocket = socketSessionHashes.get(ws);
	if (trackedSocket) {
		trackedSocket.userId = session.userId;
	}

	if (!canUseSshTerminal(session)) {
		ws.send(JSON.stringify({ type: "error", data: say("backend.sshTerminal.permissionDenied"), fatal: true }));
		closeSocket(ws);
		return;
	}

	if (ws.readyState !== WebSocket.OPEN) return;
	if (authenticatedSockets.size >= TERMINAL_CAPACITY) {
		refuseForCapacity(ws, "Terminal capacity reached", gatewayCopy("shell.terminal.gatewayFull", locale), true);
		return;
	}
	authenticatedSockets.add(ws);
	clearTimeout(preAuthTimer);
	releasePreAuth();
	// The account's own cap is counted once the shell is known (below): a reconnect that continues one of its
	// shells is not one more terminal.

	// The handshake's signature was checked before the pre-auth place; who it was minted for needs the session.
	if (handshakePayload && handshakePayload.userId !== session.userId) {
		ws.send(JSON.stringify({ type: "error", data: say("backend.sshTerminal.handshakeTokenInvalid") }));
		closeSocket(ws);
		return;
	}

	let connParams;
	try {
		connParams = await withAuthorizationDeadline(resolveServerConnection(serverId, session));
	} catch (error) {
		logger.error("failed to resolve SSH connection", error, { serverId, userId: session.userId });
		ws.send(JSON.stringify({ type: "error", data: say("backend.sshTerminal.connectionInfoDecryptFailed"), fatal: true }));
		closeSocket(ws);
		return;
	}
	if (!connParams) {
		ws.send(JSON.stringify({ type: "error", data: say("backend.sshTerminal.connectionInfoMissing"), fatal: true }));
		closeSocket(ws);
		return;
	}

	const terminalRuntimeConfig = await getSshTerminalRuntimeConfigWithFallback();
	const endpointHash = terminalEndpointHash(connParams);
	const keepAlive = SSH_DETACH_TTL_MS > 0 && url.searchParams.get("keepAlive") === "1";
	const resumeId = keepAlive ? url.searchParams.get("resume") : null;
	// How much of that shell's output the browser already has (absent: an older client).
	const offsetParam = url.searchParams.get("offset");
	const resumeOffset = offsetParam !== null && /^\d{1,15}$/.test(offsetParam) ? Number(offsetParam) : null;
	// The socket may have gone while the connection was resolved: then it must neither claim a shell nor be counted
	// (its close has already run, and nothing would take the count back).
	if (ws.readyState !== WebSocket.OPEN) return;
	// Another connection is taking this shell over right now. Not fatal: that claim settles within moments, and the
	// browser's next try (seconds away) either continues the shell or opens a new one.
	if (resumeId && resumableSessions.get(resumeId)?.claiming) {
		refuseForCapacity(ws, "SSH resume pending", gatewayCopy("shell.terminal.resumePending", locale), false);
		return;
	}
	// A reconnect continues its shell before the account's cap is counted. The socket it replaces still counts
	// until its close handshake ends — after a network drop it stays half-open for a while — so with a full set of
	// terminals every reconnect after a drop used to be refused as over the cap, the shells waiting behind it.
	const resumedShell = resumeId ? claimShellSession(resumeId, session.userId, serverId, endpointHash) : null;
	const userConnections = activeSshConnectionsByUser.get(session.userId) ?? 0;
	if (!resumedShell && userConnections >= SSH_MAX_TERMINALS_PER_USER) {
		refuseForCapacity(ws, "User terminal capacity reached", gatewayCopy("shell.terminal.userLimit", locale, { limit: SSH_MAX_TERMINALS_PER_USER }), true);
		return;
	}
	activeSshConnectionsByUser.set(session.userId, userConnections + 1);
	ws.once("close", () => {
		const count = (activeSshConnectionsByUser.get(session.userId) ?? 1) - 1;
		if (count <= 0) activeSshConnectionsByUser.delete(session.userId);
		else activeSshConnectionsByUser.set(session.userId, count);
	});
	const shell: ShellSession = resumedShell ?? {
		id: randomBytes(16).toString("hex"),
		userId: session.userId,
		sessionTokenHash: tokenHash,
		serverId,
		endpointHash,
		teamId: connParams.teamId,
		generation: 1,
		claiming: true,
		sshClient: new Client(),
		stream: undefined,
		window: null,
		keepAlive,
		attachment: null,
		history: [],
		historyBytes: 0,
		historyStart: 0,
		outputEnd: 0,
		detachedAt: null,
		paused: false,
		exit: null,
		detachTimer: undefined,
		idleTimer: undefined,
		idleTimeoutMs: terminalRuntimeConfig.sshIdleTimeoutMs ?? 0,
		ended: false,
		failureAudited: false,
	};
	const resumed = resumedShell !== null;
	if (!resumed) liveShells.add(shell);
	const generation = shell.generation;
	const ownsClaim = () => shell.generation === generation && !shell.ended;

	// The fingerprint the server presented, when it was refused: the pin may be missing or may differ.
	let presentedHostKey: string | null = null;
	let stopped = false;
	let lastAuthorizedAt = Date.now();
	let authorizationCheck: Promise<boolean> | null = null;
	let pendingInputBytes = 0;
	let pendingInputMessages = 0;
	let drainTimer: NodeJS.Timeout | undefined;
	const releaseAttachment = () => {
		if (stopped) return;
		stopped = true;
		clearInterval(drainTimer);
		drainTimer = undefined;
		if (shell.attachment?.ws === ws) shell.attachment = null;
	};
	const stopTerminal = (message: string, code = 1008, fatal = false) => {
		if (stopped) return;
		releaseAttachment();
		if (ws.readyState === WebSocket.OPEN) {
			if (ws.bufferedAmount < SSH_MAX_QUEUED_BYTES) ws.send(JSON.stringify({ type: "error", data: message, ...(fatal ? { fatal: true } : {}) }));
			closeSocket(ws, code, "SSH terminal closed");
		}
		// Refusals (revoked access, abuse of the wire protocol) end the shell
		// outright: it must not linger as a resumable session.
		endShellSession(shell);
	};
	/**
	 * This socket cannot go on (its send queue is full: the browser cannot keep
	 * up or its link died). Close it; a keep-alive shell waits for the reconnect.
	 */
	const dropConnection = (code: number) => {
		if (stopped) return;
		releaseAttachment();
		if (ws.readyState === WebSocket.OPEN) closeSocket(ws, code, "SSH terminal connection dropped");
		if (shell.keepAlive) detachShellSession(shell);
		else endShellSession(shell);
	};
	const ensureAuthorized = (force = false): Promise<boolean> => {
		if (!ownsClaim() || (stopped && !force)) return Promise.resolve(false);
		if (authorizationCheck) return authorizationCheck;
		if (!force && Date.now() - lastAuthorizedAt < SSH_AUTH_REVALIDATION_MS) return Promise.resolve(true);
		authorizationCheck = (async () => {
			let deadline: NodeJS.Timeout | undefined;
			try {
				await Promise.race([
					(async () => {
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
					})(),
					new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("Authorization unavailable")), 5_000); }),
				]);
				lastAuthorizedAt = Date.now();
				return !stopped;
			} catch (error) {
				if (!ownsClaim()) return false;
				if (stopped) { endShellSession(shell); return false; }
				if (error instanceof TerminalAccessRefused) {
					// Access was revoked or the endpoint changed: a retry is refused too.
					stopTerminal(say("backend.sshTerminal.authFailed"), 1008, true);
				} else {
					// The check itself failed (database slow or down). Still fail
					// closed — this socket stops — but keep a kept shell: the
					// reconnect authorizes from scratch before anything flows.
					logger.warn("SSH terminal authorization check unavailable; dropping the connection", { error: error instanceof Error ? error.message : String(error) });
					dropConnection(1011);
				}
				return false;
			} finally { clearTimeout(deadline); authorizationCheck = null; }
		})();
		return authorizationCheck;
	};
	// End-to-end output flow control (A3-06). `ws.bufferedAmount` only sees the
	// kernel queue; on a fast link xterm's parser, not the network, is the slow
	// part and its write buffer grew without bound. A browser that acknowledges
	// what it has rendered (`output-ack`, announced by a first ack of 0 bytes)
	// has the shell paused once a megabyte is outstanding; older clients keep
	// the socket-queue rule alone.
	let outputAckEnabled = false;
	let unackedOutputBytes = 0;
	let lastOutputAckAt = 0;
	const sendOutput = (data: Buffer) => {
		if (stopped || ws.readyState !== WebSocket.OPEN) return;
		const message = JSON.stringify({ type: "output", data: data.toString("base64") });
		let queued = 0;
		for (const client of wss.clients) queued += client.bufferedAmount;
		if (ws.bufferedAmount + Buffer.byteLength(message) > SSH_MAX_QUEUED_BYTES || queued + Buffer.byteLength(message) > SSH_MAX_TOTAL_QUEUED_BYTES) {
			dropConnection(1013);
			return;
		}
		ws.send(message);
		if (outputAckEnabled) unackedOutputBytes += data.length;
		if (ws.bufferedAmount > SSH_PAUSE_QUEUED_BYTES || (outputAckEnabled && unackedOutputBytes > SSH_PAUSE_QUEUED_BYTES)) setShellPaused(shell, true);
	};
	// Replies to ping and input go straight to the socket. A client that sends but never reads would grow
	// this queue without bound, so past the ceiling output has it is dropped as well.
	const reply = (message: Record<string, unknown>) => {
		if (stopped || ws.readyState !== WebSocket.OPEN) return;
		const text = JSON.stringify(message);
		if (ws.bufferedAmount + Buffer.byteLength(text) > SSH_MAX_QUEUED_BYTES) {
			dropConnection(1013);
			return;
		}
		ws.send(text);
	};
	const attachment: ShellAttachment = {
		ws,
		locale,
		sendOutput,
		notifyClosed: (message, reason) => {
			releaseAttachment();
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(JSON.stringify({ type: "closed", data: message, reason }));
				closeSocket(ws);
			}
		},
		fail: (message, options) => {
			releaseAttachment();
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(JSON.stringify({ type: "error", data: message, ...(options?.fatal ? { fatal: true } : {}) }));
				if (options?.code !== undefined) closeSocket(ws, options.code, "SSH terminal closed");
				else closeSocket(ws);
			}
		},
		replace: () => {
			releaseAttachment();
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(JSON.stringify({ type: "closed", data: say("backend.sshTerminal.sessionReplaced"), reason: "replaced" }));
				closeSocket(ws, SSH_CLOSE_REPLACED, "SSH shell continued by another connection");
			}
			// A half-open socket never answers the close: cut it so it stops counting.
			const cut = setTimeout(() => ws.terminate(), SSH_REPLACED_SOCKET_GRACE_MS);
			cut.unref?.();
			ws.once("close", () => clearTimeout(cut));
		},
	};
	/** `offset`: where the output that follows starts in the shell's output (see shellReplay). */
	const announceShell = (offset: number, replayTruncated: boolean) => {
		ws.send(JSON.stringify({ type: "connected", inputAck: true, heartbeat: true }));
		ws.send(JSON.stringify({
			type: "session",
			resumeId: shell.keepAlive ? shell.id : null,
			resumed,
			keepAliveMs: shell.keepAlive ? SSH_DETACH_TTL_MS : 0,
			offset,
			// The replay that follows lost its beginning (the history overflowed).
			replayTruncated,
		}));
	};

	if (!resumed) {
		shell.sshClient.on("ready", () => {
			shell.sshClient.shell({ term: "xterm-256color", ...(shell.window ?? {}) }, (err, stream) => {
				if (err) {
					shell.attachment?.fail(t("backend.sshTerminal.shellCreationFailed", shell.attachment.locale, { message: err.message }));
					auditTerminalFailure(shell, err.message);
					endShellSession(shell);
					return;
				}
				if (shell.ended) {
					try { stream.close(); } catch { /* best-effort */ }
					return;
				}
				shell.stream = stream;
				void auditTerminal(shell, "server.ssh.connected").catch(() => undefined);
				// A resize may have arrived while the shell request was in flight.
				if (shell.window) stream.setWindow(shell.window.rows, shell.window.cols, 0, 0);
				if (shell.attachment?.ws === ws) announceShell(shell.outputEnd, false);
				resetShellIdle(shell);
				stream.on("data", (data: Buffer) => deliverShellOutput(shell, data));
				stream.stderr?.on("data", (data: Buffer) => deliverShellOutput(shell, data));
				// `exit` arrives before `close` when the shell itself ended
				// (exit, logout, killed): that end is deliberate.
				stream.on("exit", (code: unknown, signal: unknown) => {
					shell.exit = {
						code: typeof code === "number" ? code : null,
						signal: typeof signal === "string" ? signal : null,
					};
				});
				stream.on("close", () => {
					const exit = shell.exit;
					if (!exit) endShellSession(shell, { key: "backend.sshTerminal.connectionClosed" }, "lost");
					else if (exit.code !== null) endShellSession(shell, { key: "backend.sshTerminal.shellExited", vars: { code: exit.code } }, "exit");
					else endShellSession(shell, { key: "backend.sshTerminal.shellKilled", vars: { signal: exit.signal ?? "?" } }, "exit");
				});
			});
		});
		shell.sshClient.on("error", (err) => {
			const hostKey = { pinned: connParams.hostKeySha256, presented: presentedHostKey };
			shell.attachment?.fail(describeTerminalSshError(err, hostKey, shell.attachment.locale), { fatal: isPermanentTerminalSshError(err) });
			// The audit log is read by everyone: in the platform's language.
			auditTerminalFailure(shell, describeTerminalSshError(err, hostKey));
			endShellSession(shell);
		});
		// The SSH connection itself went away (server restart, network): the
		// browser retries, which opens a new shell once the server is back.
		shell.sshClient.on("end", () => endShellSession(shell, { key: "backend.sshTerminal.connectionLost" }, "lost"));
		shell.sshClient.on("close", () => endShellSession(shell, { key: "backend.sshTerminal.connectionLost" }, "lost"));
	}

	let pingWindowStart = 0;
	let pingsInWindow = 0;
	ws.on("message", (raw, binary) => {
		if (stopped || !ownsClaim() || shell.attachment !== attachment) return;
		try {
			const text = raw.toString();
			const messageBytes = Buffer.byteLength(text);
			if (binary || messageBytes > SSH_MAX_MESSAGE_BYTES) throw new Error("Invalid message");
			const msg = JSON.parse(text);
			if (!msg || typeof msg !== "object") throw new Error("Invalid message");
			if (msg.type === "ping") {
				// The browser checks that this socket still reaches the gateway
				// (browsers cannot see WebSocket pings). Not shell activity.
				if (msg.id !== undefined && (!Number.isSafeInteger(msg.id) || msg.id < 0)) throw new Error("Invalid ping");
				const now = Date.now();
				if (now - pingWindowStart >= 1_000) { pingWindowStart = now; pingsInWindow = 0; }
				if (++pingsInWindow > SSH_MAX_PINGS_PER_SECOND) throw new Error("Too many pings");
				reply({ type: "pong", ...(msg.id !== undefined ? { id: msg.id } : {}) });
				return;
			}
			if (msg.type === "output-ack") {
				// Bytes the browser has rendered. Not shell activity, and never queued behind input.
				if (!Number.isSafeInteger(msg.bytes) || msg.bytes < 0) throw new Error("Invalid output ack");
				outputAckEnabled = true;
				lastOutputAckAt = Date.now();
				unackedOutputBytes = Math.max(0, unackedOutputBytes - msg.bytes);
				return;
			}
			if (msg.type === "end") {
				// The user closed this terminal: end the shell rather than keep it for a reconnect.
				releaseAttachment();
				endShellSession(shell);
				if (ws.readyState === WebSocket.OPEN) closeSocket(ws, 1000, "SSH terminal closed");
				return;
			}
			if (pendingInputMessages >= 64 || pendingInputBytes + messageBytes > 256 * 1024 || pendingSshInputBytes + messageBytes > 8 * 1024 * 1024) throw new Error("Input queue full");
			if (msg.type === "input") {
				if (typeof msg.data !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(msg.data)) throw new Error("Invalid input");
				if (msg.id !== undefined && (!Number.isSafeInteger(msg.id) || msg.id < 1)) throw new Error("Invalid input sequence");
			} else if (msg.type === "resize") {
				if (!Number.isSafeInteger(msg.rows) || msg.rows < 1 || msg.rows > 500 || !Number.isSafeInteger(msg.cols) || msg.cols < 1 || msg.cols > 1000) throw new Error("Invalid resize");
			} else throw new Error("Invalid message type");
			pendingInputBytes += messageBytes;
			pendingSshInputBytes += messageBytes;
			pendingInputMessages++;
			void ensureAuthorized().then(async (allowed) => {
				if (!allowed || stopped || !ownsClaim() || shell.attachment !== attachment) return;
				if (msg.type === "resize") shell.window = { rows: msg.rows, cols: msg.cols };
				const sshStream = shell.stream;
				if (!sshStream) return;
				resetShellIdle(shell);
				if (msg.type === "input") {
					if (sshStream.writableLength > 1024 * 1024) { stopTerminal(say("backend.sshTerminal.connectionClosed"), 1013); return; }
					if (msg.id === undefined) {
						// Existing clients retain their original wire protocol.
						sshStream.write(Buffer.from(msg.data, "base64"));
					} else {
						await new Promise<void>((resolve, reject) => {
							sshStream.write(Buffer.from(msg.data, "base64"), (error?: Error | null) => error ? reject(error) : resolve());
						});
						reply({ type: "input-ack", id: msg.id });
					}
				} else sshStream.setWindow(msg.rows, msg.cols, 0, 0);
			}).catch(() => stopTerminal(say("backend.sshTerminal.connectionClosed"))).finally(() => {
				pendingInputBytes -= messageBytes;
				pendingSshInputBytes -= messageBytes;
				pendingInputMessages--;
			});
		} catch {
			stopTerminal(say("backend.sshTerminal.connectionClosed"));
		}
	});

	ws.on("close", () => {
		if (stopped || !ownsClaim()) return;
		releaseAttachment();
		// Opted-in terminals keep their shell for a reconnect; others end here.
		if (shell.keepAlive) detachShellSession(shell);
		else endShellSession(shell);
	});

	// OPEN-1: buildTerminalSshConfig pins enforceHostKeyPin, so an unpinned
	// host key fails the handshake here instead of being silently accepted.
	// The awaits above (session verify, runtime config) can outlive the client
	// (tab closed mid-handshake): connecting then would open an SSH shell that
	// only the idle reaper — or nothing, when the idle timeout is disabled —
	// would ever close. Bail instead (and give a claimed shell back).
	clearInterval(shell.authorizationTimer);
	shell.authorizationTimer = setInterval(() => { void ensureAuthorized(true); }, SSH_AUTH_REVALIDATION_MS);
	shell.authorizationTimer.unref?.();
	if (ws.readyState !== WebSocket.OPEN) {
		releaseAttachment();
		if (!resumed) endShellSession(shell);
		if (resumed) detachShellSession(shell);
		return;
	}
	if (!resumed) {
		try {
			shell.releaseRegistration = await registerTerminalSession(serverId, () => {
				shell.sshClient.destroy();
				endShellSession(shell, { key: "backend.sshTerminal.authFailed" });
				if (ws.readyState === WebSocket.OPEN) closeSocket(ws, 1008);
			});
		} catch {
			stopTerminal(say("backend.sshTerminal.authFailed"), 1008, true);
			return;
		}
		if (shell.ended) { shell.releaseRegistration(); return; }
	}
	const authorized = await ensureAuthorized(true);
	if (stopped || shell.generation !== generation || ws.readyState !== WebSocket.OPEN) return;
	if (shell.ended) {
		// The shell ended while this connection was being authorized.
		ws.send(JSON.stringify({ type: "closed", data: say("backend.sshTerminal.connectionLost"), reason: "lost" }));
		closeSocket(ws);
		return;
	}
	if (!authorized) return;
	// What this browser has not seen yet; planned before attaching resets the detach point.
	const replay = resumed ? shellReplay(shell, resumeOffset) : null;
	shell.claiming = false;
	shell.attachment = attachment;
	// The shell now answers to the cookie of the browser attached to it: signing that one out ends it.
	shell.sessionTokenHash = tokenHash;
	shell.detachedAt = null;
	// From here on a reconnect may continue this shell (see claimShellSession).
	if (shell.keepAlive) resumableSessions.set(shell.id, shell);
	drainTimer = setInterval(() => {
		if (!shell.paused || stopped || shell.attachment !== attachment || ws.bufferedAmount >= SSH_RESUME_QUEUED_BYTES) return;
		if (outputAckEnabled && unackedOutputBytes >= SSH_RESUME_QUEUED_BYTES) {
			// A browser that stopped acknowledging (frozen tab, old client) must not wedge the shell for ever.
			if (Date.now() - lastOutputAckAt < SSH_OUTPUT_ACK_STALL_MS) return;
			unackedOutputBytes = 0;
		}
		setShellPaused(shell, false);
	}, 125);
	drainTimer.unref?.();
	// The listener above is in place: hand it what arrived while the session was being verified. This used to happen
	// only on the connect path, so a resumed shell lost the browser's first resize (A3-09).
	ws.off("message", bufferEarlyMessage);
	for (const [raw, binary] of earlyMessages.splice(0)) ws.emit("message", raw, binary);
	// A buffered end frame can synchronously tear down the shell and release its registration.
	if (stopped || !ownsClaim() || ws.readyState !== WebSocket.OPEN) return;
	if (replay) {
		// The shell is live: hand over what this browser has not seen yet.
		announceShell(replay.from, replay.truncated);
		resetShellIdle(shell);
		if (replay.data.length > 0) sendOutput(replay.data);
		// A previous socket may have paused the output; this one starts drained.
		setShellPaused(shell, false);
		return;
	}
	try {
		shell.sshClient.connect(buildTerminalSshConfig(connParams, terminalRuntimeConfig, (fingerprint) => { presentedHostKey = fingerprint; }));
	} catch (error) {
		// ssh2 throws, rather than emitting 'error', for a private key it cannot parse. Uncaught, this left the
		// browser on "connecting" for ever with nothing logged or audited.
		const failure = error instanceof Error ? error : new Error(String(error));
		shell.attachment?.fail(describeTerminalSshError(failure, undefined, locale), { fatal: true });
		auditTerminalFailure(shell, describeTerminalSshError(failure));
		endShellSession(shell);
	}
});

const shouldStartServer = process.env.NODE_ENV !== "test";

if (shouldStartServer) {
	// A page that has not chosen a language is shown the platform default;
	// the gateway words its notices for such a page in the same one.
	void startBackgroundCopyLocaleSync();
	// Sign-outs reach the gateway over the notification bus (see lib/ws/session-signout); it delivers nothing else here.
	void getNotificationBus().start((userId, message) => { deliverSessionSignout(userId, message); });
	server.listen(PORT, HOST, () => {
		// Server start is visible via process lifecycle; no console needed
	});
}

function shutdown() {
	closeRdp();
	// Every shell ends with an audit row; the database is closed only after those writes.
	const shellsEnded = endAllShellsForShutdown();
	if (wsHeartbeatTimer) clearInterval(wsHeartbeatTimer);
	wss.close();
	server.close();
	// $disconnect is async; without waiting (or bounding the wait) the old
	// synchronous process.exit(0) cut it off mid-flight every time. The force
	// timer mirrors server.ts so a stuck handle can never hang the exit.
	const forceExit = setTimeout(() => process.exit(0), 15_000);
	forceExit.unref?.();
	void shellsEnded
		.finally(() => Promise.allSettled([closeTerminalRegistry(), getNotificationBus().stop(), prisma.$disconnect()]))
		.finally(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

process.on("unhandledRejection", (reason) => {
	logger.error("Unhandled rejection:", reason);
});
process.on("uncaughtException", (err) => {
	// A crash must not report a clean exit: systemd `Restart=on-failure` units
	// and container supervisors key on non-zero exit codes. Best-effort
	// cleanup, then exit 1 so the failure is observable and restarted.
	logger.error("Uncaught exception:", err);
	try {
		closeRdp();
		endAllDetachedSessions();
		if (wsHeartbeatTimer) clearInterval(wsHeartbeatTimer);
		wss.close();
		server.close();
		void prisma.$disconnect().catch(() => {});
	} catch {
		// best-effort only
	}
	process.exit(1);
});
