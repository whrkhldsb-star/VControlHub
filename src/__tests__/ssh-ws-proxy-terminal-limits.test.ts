// @vitest-environment node
/**
 * Fable UX audit, Wave 4B — S5-P2-5: the SSH terminal gateway's capacity refusals and its shutdown.
 *
 * The gateway runs for real on mocked sockets (the same harness as src/__tests__/ssh-ws-proxy-session.test.ts):
 * a refusal says why before it closes, a reconnect continues its shell before the account's cap is counted, and a
 * graceful stop writes the closing audit row of every terminal, attached ones included.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	connection: undefined as unknown as (...args: unknown[]) => Promise<void>,
	clients: new Set<{ bufferedAmount: number }>(),
	streams: [] as Array<EventEmitter & { close: ReturnType<typeof vi.fn> }>,
	verify: vi.fn(),
	server: vi.fn(),
	handshakeUserId: "gw-user",
	audit: vi.fn(async (..._args: unknown[]) => undefined),
}));
vi.mock("http", async (original) => {
	const http = await original<typeof import("node:http")>();
	const { EventEmitter: Emitter } = await import("node:events");
	const createServer = () => new Emitter();
	return { ...http, createServer, default: { ...http, createServer } };
});
vi.mock("ws", async () => {
	const { EventEmitter: Emitter } = await import("node:events");
	return { WebSocket: { OPEN: 1 }, WebSocketServer: class extends Emitter {
		clients = state.clients;
		override on(event: string | symbol, listener: (...args: unknown[]) => void) {
			if (event === "connection") state.connection = listener as typeof state.connection;
			return super.on(event, listener);
		}
	} };
});
vi.mock("ssh2", async () => {
	const { EventEmitter: Emitter } = await import("node:events");
	return { Client: class extends Emitter {
		connect() { this.emit("ready"); }
		shell(_options: unknown, callback: (error: null, stream: unknown) => void) {
			const stream = Object.assign(new Emitter(), { write: vi.fn(), close: vi.fn(), setWindow: vi.fn(), pause: vi.fn(), resume: vi.fn(), writableLength: 0, stderr: new Emitter() });
			state.streams.push(stream);
			callback(null, stream);
		}
		destroy() {}
		end() {}
	} };
});
vi.mock("@/lib/db", () => ({ prisma: { server: { findFirst: state.server, findUnique: async () => ({ teamId: "gw-team" }) }, $disconnect: vi.fn() } }));
vi.mock("@/lib/audit/service", () => ({ auditUserAction: state.audit }));
vi.mock("@/lib/auth/session", () => ({ getSessionCookieName: () => "gw_session", verifySessionToken: state.verify, sessionTokenExpiresAt: () => Date.now() + 3_600_000 }));
vi.mock("@/lib/auth/ssh-ws-token", () => ({ verifySshWsHandshakeToken: () => ({ userId: state.handshakeUserId }) }));
vi.mock("@/lib/auth/team-scope", () => ({ serverTeamWhere: () => ({ teamId: "gw-team" }) }));
vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({ decryptServerPassword: (v: string) => v, decryptSshPrivateKey: (v: string) => v, decryptSshKeyPassphrase: (v: string) => v }));
vi.mock("@/lib/ssh/client", () => ({ createVerifiedSshConfig: (v: unknown) => v }));
vi.mock("@/lib/rdp/ws", () => ({ setupRdpWebSocket: () => () => undefined }));
vi.mock("@/lib/runtime-settings/service", () => ({ getSshTerminalRuntimeConfig: async () => ({ wsHeartbeatIntervalMs: 30_000, sshIdleTimeoutMs: 0 }) }));
vi.mock("@/lib/server/terminal-handover", () => ({ registerTerminalSession: vi.fn(async () => () => {}), closeTerminalRegistry: vi.fn(async () => {}) }));

const initialProcessListeners = new Map<string, ReturnType<typeof process.listeners>>();
beforeEach(() => {
	for (const event of ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"]) initialProcessListeners.set(event, process.listeners(event));
	vi.resetModules();
	vi.useFakeTimers();
	state.clients.clear();
	state.streams = [];
	state.verify.mockReset();
	state.server.mockReset();
	state.audit.mockReset();
	state.audit.mockResolvedValue(undefined);
	state.handshakeUserId = "gw-user";
	vi.stubEnv("SSH_WS_SECRET", "fixture-only");
	vi.stubEnv("SSH_WS_ALLOWED_ORIGINS", "http://127.0.0.1:15430");
	vi.stubEnv("SSH_WS_DETACH_TTL_MS", "60000");
	state.verify.mockResolvedValue(identity("gw-user"));
	state.server.mockResolvedValue({ id: "gw-server", enabled: true, operatingSystem: "LINUX", host: "192.0.2.2", port: 22, username: "gw", connectionType: "PASSWORD", password: "fixture-only", sshKey: null, hostKeySha256: "fixture-pin", teamId: "gw-team" });
});
afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	for (const [event, listeners] of initialProcessListeners) {
		for (const listener of process.listeners(event)) if (!listeners.includes(listener)) process.removeListener(event, listener);
	}
});

function identity(userId: string) {
	return { userId, username: userId, roles: ["operator"], permissions: ["server:ssh"], currentTeamId: "gw-team", mustChangePassword: false };
}

type Socket = EventEmitter & { readyState: number; bufferedAmount: number; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; ping: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> };

/** A browser's socket on an English page; `halfOpen`: a dropped network, whose close never reaches the gateway. */
async function connect(query = "", options: { halfOpen?: boolean } = {}): Promise<Socket> {
	await import("@/ssh-ws-proxy");
	const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), ping: vi.fn(), terminate: vi.fn() }) as Socket;
	socket.close.mockImplementation(() => {
		if (options.halfOpen || socket.readyState === 3) return;
		socket.readyState = 3;
		state.clients.delete(socket);
		socket.emit("close");
	});
	socket.ping.mockImplementation(() => socket.emit("pong"));
	state.clients.add(socket);
	await state.connection(socket, { url: `/ssh?serverId=gw-server&handshake=fixture${query}`, headers: { origin: "http://127.0.0.1:15430", cookie: "gw_session=fixture-cookie; vps-locale=en" } });
	return socket;
}

const frames = (socket: Socket) => socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
const connected = (socket: Socket) => frames(socket).some((frame) => frame.type === "connected");
const sessionOf = (socket: Socket) => frames(socket).find((frame) => frame.type === "session") as { resumeId: string | null; resumed: boolean } | undefined;

it("says the account's terminal limit before closing for it, and the browser waits for the user", async () => {
	for (let i = 0; i < 8; i++) expect(connected(await connect())).toBe(true);
	const refused = await connect();
	expect(refused.close).toHaveBeenCalledWith(1013, "User terminal capacity reached");
	const error = frames(refused).find((frame) => frame.type === "error");
	expect(error).toEqual({ type: "error", data: "You already have 8 terminals open, the most allowed. Close one, then click Reconnect.", fatal: true });
	// Said before the close, so the terminal shows it instead of "connection failed".
	expect(refused.send.mock.invocationCallOrder[0]!).toBeLessThan(refused.close.mock.invocationCallOrder[0]!);
});

it("says the gateway is full before closing for it", async () => {
	for (let i = 0; i < 64; i++) {
		state.handshakeUserId = `gw-user-${i}`;
		state.verify.mockResolvedValue(identity(state.handshakeUserId));
		await connect();
	}
	state.handshakeUserId = "gw-user-overflow";
	state.verify.mockResolvedValue(identity(state.handshakeUserId));
	const refused = await connect();
	expect(refused.close).toHaveBeenCalledWith(1013, "Terminal capacity reached");
	expect(frames(refused).find((frame) => frame.type === "error")).toMatchObject({ fatal: true, data: expect.stringContaining("The terminal gateway is full") });
});

it("continues a shell after a network drop although the account's terminals are all still counted", async () => {
	// Eight kept terminals, then the network drops: their sockets stay half-open on the gateway.
	const terminals: Socket[] = [];
	for (let i = 0; i < 8; i++) terminals.push(await connect("&keepAlive=1", { halfOpen: true }));
	const { resumeId } = sessionOf(terminals[0]!)!;
	expect(resumeId).toBeTruthy();

	// The reconnect takes its shell over before the cap is counted; it used to be refused as a ninth terminal.
	const resumed = await connect(`&keepAlive=1&resume=${resumeId}&offset=0`);
	expect(resumed.close).not.toHaveBeenCalled();
	expect(connected(resumed)).toBe(true);
	expect(sessionOf(resumed)?.resumed).toBe(true);
	expect(terminals[0]!.close).toHaveBeenCalledWith(4001, expect.any(String));
	expect(state.streams[0]!.close).not.toHaveBeenCalled();

	// A new shell is still one terminal too many.
	const ninth = await connect("&keepAlive=1");
	expect(ninth.close).toHaveBeenCalledWith(1013, "User terminal capacity reached");
	expect(state.streams).toHaveLength(8);
});

it("says a resume is already under way, without making the browser wait for the user", async () => {
	const original = await connect("&keepAlive=1");
	const query = `&keepAlive=1&resume=${sessionOf(original)!.resumeId}`;
	const verified = identity("gw-user");
	const gate = Promise.withResolvers<typeof verified>();
	const claimed = Promise.withResolvers<void>();
	state.verify.mockResolvedValueOnce(verified).mockImplementationOnce(() => {
		claimed.resolve();
		return gate.promise;
	});
	const first = connect(query);
	await claimed.promise;
	const second = await connect(query);
	expect(second.close).toHaveBeenCalledWith(1013, "SSH resume pending");
	const error = frames(second).find((frame) => frame.type === "error");
	expect(error).toMatchObject({ data: "This terminal is being resumed over another connection. It will retry on its own." });
	// Not fatal: the other claim settles in a moment, and the browser's own retry continues the shell.
	expect(error).not.toHaveProperty("fatal");
	gate.resolve(verified);
	expect(sessionOf(await first)?.resumed).toBe(true);
});

it("ends every terminal on a graceful stop, attached ones too, and waits for their audit rows", async () => {
	const { endAllShellsForShutdown } = await import("@/ssh-ws-proxy");
	const kept = await connect("&keepAlive=1");
	const plain = await connect();
	state.audit.mockClear();
	const written = Promise.withResolvers<undefined>();
	state.audit.mockImplementation(() => written.promise);

	let settled = false;
	const stopping = endAllShellsForShutdown().then(() => { settled = true; });
	await vi.advanceTimersByTimeAsync(0);
	// Not done before the rows are written: the database is closed only after them.
	expect(settled).toBe(false);
	written.resolve(undefined);
	await stopping;

	const closings = state.audit.mock.calls.filter(([, action]) => action === "server.ssh.closed");
	expect(closings).toHaveLength(2);
	for (const call of closings) expect(call).toEqual(["gw-user", "server.ssh.closed", { serverId: "gw-server", reason: "gateway_shutdown" }, undefined, "gw-team"]);
	for (const socket of [kept, plain]) {
		// The browser is told why, and reconnects on its own once the gateway is back.
		expect(frames(socket).find((frame) => frame.type === "closed")).toEqual({ type: "closed", data: "The terminal gateway is restarting. The terminal will reconnect on its own.", reason: "lost" });
	}
	expect(state.streams.every((stream) => stream.close.mock.calls.length > 0)).toBe(true);
});
