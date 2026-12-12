import { createServer, type IncomingMessage } from "http";
import { WebSocketServer, type WebSocket } from "ws";
import { wsOriginAllowed } from "@/lib/auth/ws-origin";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { getWsSnapshot, recordWsEvent, setWsActive } from "@/lib/logging/runtime-metrics";
import { mayScrapeGateway } from "@/lib/monitoring/gateway-metrics";
import { rateLimitIpKey } from "@/lib/rate-limit";
import { setupRdpWebSocket } from "@/lib/rdp/ws";
import { closeTerminalRegistry } from "@/lib/server/terminal-handover";
import { startBackgroundCopyLocaleSync } from "@/lib/settings/background-locale";
import { getNotificationBus } from "@/lib/ws/notification-bus";
import { PreAuthLimiter, upgradeClientAddress } from "@/lib/ws/pre-auth-limiter";
import { deliverSessionSignout } from "@/lib/ws/session-signout";
import { SSH_MAX_MESSAGE_BYTES } from "./frames";
import { HOST, PORT, SSH_WS_SECRET, logger } from "./runtime";
import { endAllDetachedSessions, endAllShellsForShutdown } from "./shells";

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
const PRE_AUTH_WINDOW_MS = 10_000;
/** Terminals open at once in this process (all users). */
const TERMINAL_CAPACITY = 64;
const MAX_WS_CONNECTIONS = Math.min(config.ssh.wsMaxConnections, TERMINAL_CAPACITY);

/** Hold one pre-auth slot until the socket closes or is admitted to the terminal pool. */
export function reservePreAuthSlot(ws: WebSocket, req: IncomingMessage) {
	// Until the session is verified this socket holds one of the few unauthenticated places, counted per client
	// address the way HTTP rate limits count it (an IPv6 client by its /64, which one host has to itself).
	const releasePreAuth = preAuthSockets.acquire(rateLimitIpKey(upgradeClientAddress(req)));
	if (!releasePreAuth) return null;
	const preAuthTimer = setTimeout(() => ws.terminate(), PRE_AUTH_WINDOW_MS);
	preAuthTimer.unref?.();
	ws.once("close", () => {
		clearTimeout(preAuthTimer);
		releasePreAuth();
		authenticatedSockets.delete(ws);
	});
	return function admit() {
		// Other upgrades can finish authentication while this socket waits for its session.
		if (authenticatedSockets.size >= MAX_WS_CONNECTIONS) return false;
		authenticatedSockets.add(ws);
		clearTimeout(preAuthTimer);
		releasePreAuth();
		return true;
	};
}

const ALLOWED_ORIGINS = config.ssh.wsAllowedOrigins;

export function isOriginAllowed(req: IncomingMessage): boolean {
	if (ALLOWED_ORIGINS.length === 0) {
		// Strict: reject connections when no origins are configured.
		// This prevents WebSocket CSRF when SSH_WS_ALLOWED_ORIGINS is missing.
		logger.error("SSH_WS_ALLOWED_ORIGINS is not configured — rejecting WebSocket connection. Set this env var to allow connections.");
		return false;
	}
	return wsOriginAllowed(req.headers.origin, ALLOWED_ORIGINS);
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
		const active = wss.clients.size;
		setWsActive("ssh", active);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ websocket: getWsSnapshot().ssh, activeClients: active }));
		return;
	}
	res.writeHead(204);
	res.end();
});

const closeRdp = setupRdpWebSocket(server);

export const wss = new WebSocketServer({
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

export function startGateway(stopHeartbeat: () => void) {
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
		stopHeartbeat();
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
			stopHeartbeat();
			wss.close();
			server.close();
			void prisma.$disconnect().catch(() => {});
		} catch {
			// best-effort only
		}
		process.exit(1);
	});
}
