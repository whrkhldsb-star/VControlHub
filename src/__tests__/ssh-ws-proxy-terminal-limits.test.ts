// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, type Mock, vi } from "vitest";

const state = vi.hoisted(() => ({
  connection: undefined as unknown as (...args: unknown[]) => Promise<void>,
  clients: new Set<{ bufferedAmount: number }>(),
  streams: [] as Array<EventEmitter & { close: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> }>,
  verify: vi.fn(),
  server: vi.fn(),
  handshakeUserId: "gw-user",
  audit: vi.fn(async (..._args: unknown[]) => undefined),
}));
vi.mock("http", async (original) => {
  const http = await original<typeof import("node:http")>();
  const { EventEmitter: Emitter } = await import("node:events");
  const createServer = () => Object.assign(new Emitter(), { close: () => undefined });
  return { ...http, createServer, default: { ...http, createServer } };
});
vi.mock("ws", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  return { WebSocket: { OPEN: 1 }, WebSocketServer: class extends Emitter {
    clients = state.clients;
    close() {}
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
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: state.audit }));
vi.mock("@/lib/auth/session", () => ({ getSessionCookieName: () => "gw_session", verifySessionToken: state.verify, sessionTokenExpiresAt: () => Date.now() + 3_600_000 }));
vi.mock("@/lib/auth/ssh-ws-token", () => ({ verifySshWsHandshakeToken: () => ({ userId: state.handshakeUserId }) }));
vi.mock("@/lib/auth/team-scope", () => ({ serverTeamWhere: () => ({ teamId: "gw-team" }) }));
vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({ decryptServerPassword: (v: string) => v, decryptSshPrivateKey: (v: string) => v, decryptSshKeyPassphrase: (v: string) => v }));
vi.mock("@/lib/ssh/client", () => ({ createSshConfig: (v: unknown) => v }));
vi.mock("@/lib/rdp/ws", () => ({ setupRdpWebSocket: () => () => undefined }));
vi.mock("@/lib/settings/runtime", () => ({ getSshTerminalRuntimeConfig: async () => ({ wsHeartbeatIntervalMs: 30_000, sshIdleTimeoutMs: 0 }) }));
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

type Socket = EventEmitter & { readyState: number; bufferedAmount: number; send: ReturnType<typeof vi.fn>; close: Mock<(code?: number, reason?: string) => void>; ping: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> };

/** A browser's socket on an English page; `halfOpen`: a dropped network, whose close never reaches the gateway. */
async function connect(query = "", options: { halfOpen?: boolean; configure?: (socket: Socket) => void } = {}): Promise<Socket> {
  await import("@/ssh-ws-proxy");
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), ping: vi.fn(), terminate: vi.fn() }) as Socket;
  socket.close.mockImplementation(() => {
    if (options.halfOpen || socket.readyState === 3) return;
    socket.readyState = 3;
    state.clients.delete(socket);
    socket.emit("close");
  });
  socket.ping.mockImplementation(() => socket.emit("pong"));
  options.configure?.(socket);
  state.clients.add(socket);
  await state.connection(socket, { url: `/ssh?serverId=gw-server&handshake=fixture${query}`, headers: { origin: "http://127.0.0.1:15430", cookie: "gw_session=fixture-cookie; vps-locale=en" } });
  return socket;
}

const frames = (socket: Socket) => socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
const connected = (socket: Socket) => frames(socket).some((frame) => frame.type === "connected");
const sessionOf = (socket: Socket) => frames(socket).find((frame) => frame.type === "session") as { resumeId: string | null; resumed: boolean } | undefined;

const clientLimit = 4 * 1024 * 1024;
const chunk = Buffer.from("x");
const output = JSON.stringify({ type: "output", data: chunk.toString("base64") });
const frameBytes = Buffer.byteLength(output) + 2;

async function terminal() {
  state.handshakeUserId = `gw-user-${state.streams.length}`;
  state.verify.mockResolvedValue(identity(state.handshakeUserId));
  const socket = await connect();
  const stream = state.streams.at(-1)!;
  return { socket, stream, write: () => stream.emit("data", chunk) };
}

// Simulate the transport queuing a short frame behind a partial write.
function fill({ socket, write }: Awaited<ReturnType<typeof terminal>>, target = clientLimit) {
  socket.bufferedAmount = target - frameBytes;
  socket.send.mockImplementationOnce((text: string) => { socket.bufferedAmount += Buffer.byteLength(text) + 2; });
  write();
  expect(socket.bufferedAmount).toBe(target);
  expect(socket.close).not.toHaveBeenCalled();
  return socket.send.mock.calls.at(-1)![1] as (error?: Error) => void;
}

it("tells a browser to try again while its server is held for a change, without calling it a failed sign-in", async () => {
  const { registerTerminalSession } = await import("@/lib/server/terminal-handover");
  const { AdvisoryLockBusyError } = await import("@/lib/concurrency/advisory-lock");
  vi.mocked(registerTerminalSession).mockRejectedValueOnce(new AdvisoryLockBusyError("server-delete", "held", null));
  const socket = await connect();
  expect(connected(socket)).toBe(false);
  expect(frames(socket)).toContainEqual({ type: "error", data: "Another operation on this resource is still in progress. Try again shortly." });
  expect(socket.close).toHaveBeenCalledWith(1013, expect.any(String));
  expect(state.streams).toHaveLength(0);
});

it("bounds each socket at 4 MiB without inspecting another session on output", async () => {
  const other = await terminal();
  const writer = await terminal();
  const readOther = vi.fn(() => 0);
  Object.defineProperty(other.socket, "bufferedAmount", { get: readOther });
  fill(writer);
  expect(writer.stream.pause).toHaveBeenCalledOnce();
  writer.write();
  expect(writer.socket.close).toHaveBeenCalledWith(1013, expect.any(String));
  expect(readOther).not.toHaveBeenCalled();
});

it("shares the 32 MiB ceiling across users and reconciles partial writes, idle drains and closes exactly once", async () => {
  const writers = [];
  for (let i = 0; i < 8; i++) writers.push(await terminal());
  const blocked = await terminal();
  const replacement = await terminal();
  const overflow = await terminal();
  const first = writers[0]!;
  const flushed = fill(first);
  for (const writer of writers.slice(1)) fill(writer);
  blocked.write();
  expect(blocked.socket.close).toHaveBeenCalledWith(1013, expect.any(String));

  first.socket.bufferedAmount -= frameBytes;
  flushed();
  fill(replacement, frameBytes);
  first.socket.bufferedAmount = 0;
  await vi.advanceTimersByTimeAsync(125);
  expect(first.stream.resume).toHaveBeenCalledOnce();
  // Leave a small, unpaused queue to drain without another send.
  replacement.socket.bufferedAmount = 0;
  await vi.advanceTimersByTimeAsync(125);
  const lateWrite = fill(first);
  first.socket.close();
  lateWrite(new Error("closed"));
  fill(replacement, clientLimit - frameBytes + 1);
  overflow.write();
  expect(overflow.socket.close).toHaveBeenCalledWith(1013, expect.any(String));
});

it.each(["throw", "callback"])("releases the failed writer's bytes on %s without debiting other sessions", async failure => {
  const failed = await terminal();
  const writers = [];
  for (let i = 0; i < 8; i++) writers.push(await terminal());
  const overflow = await terminal();
  for (const writer of writers.slice(1)) fill(writer);
  failed.socket.bufferedAmount = 1000;
  failed.socket.send.mockImplementationOnce((_text: string, done: (error: Error) => void) => {
    failed.socket.bufferedAmount += frameBytes;
    if (failure === "throw") throw new Error("send failed");
    queueMicrotask(() => done(new Error("write failed")));
  });
  failed.write();
  await Promise.resolve();
  expect(failed.socket.close).toHaveBeenCalledWith(1011, expect.any(String));
  fill(writers[0]!);
  overflow.write();
  expect(overflow.socket.close).toHaveBeenCalledWith(1013, expect.any(String));
});

it("counts replay against other sessions and keeps a backed-up resumed stream paused until drain", async () => {
  const writers = [];
  for (let i = 0; i < 8; i++) writers.push(await terminal());
  const blocked = await terminal();
  const first = await connect("&keepAlive=1");
  const stream = state.streams.at(-1)!;
  stream.emit("data", chunk);
  first.close();
  const resumed = await connect(`&keepAlive=1&resume=${sessionOf(first)!.resumeId}&offset=0`, {
    configure(socket) {
      socket.send.mockImplementation((text: string) => {
        if (text === output) socket.bufferedAmount = 2 * 1024 * 1024;
      });
    },
  });
  expect(sessionOf(resumed)?.resumed).toBe(true);
  expect(stream.pause).toHaveBeenCalledOnce();
  expect(stream.resume).not.toHaveBeenCalled();
  for (const writer of writers.slice(1)) fill(writer);
  fill(writers[0]!, clientLimit / 2);
  blocked.write();
  expect(blocked.socket.close).toHaveBeenCalledWith(1013, expect.any(String));
  resumed.bufferedAmount = 0;
  await vi.advanceTimersByTimeAsync(125);
  expect(stream.resume).toHaveBeenCalledOnce();
  fill(writers[0]!);
});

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
  vi.stubEnv("SSH_WS_MAX_CONNECTIONS", "100");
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

it("rechecks the configured socket limit when concurrent session checks finish out of order", async () => {
  vi.stubEnv("SSH_WS_MAX_CONNECTIONS", "1");
  const verifying = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<ReturnType<typeof identity>>();
  state.verify.mockImplementationOnce(() => {
    verifying.resolve();
    return delayed.promise;
  });

  const first = connect();
  await verifying.promise;
  const admitted = await connect();
  expect(connected(admitted)).toBe(true);
  delayed.resolve(identity("gw-user"));
  const refused = await first;

  expect(refused.close).toHaveBeenCalledWith(1013, "Terminal capacity reached");
  expect(connected(refused)).toBe(false);
  expect(state.streams).toHaveLength(1);
  expect(state.clients.size).toBe(1);
  admitted.close();
  expect(connected(await connect())).toBe(true);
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

it("ends every terminal on a graceful stop, attached ones too, and closes the database after their audit records", async () => {
  const kept = await connect("&keepAlive=1");
  const plain = await connect();
  state.audit.mockClear();
  const { trackAuditWrite } = await import("@/lib/auth/audit-backlog");
  const written = Promise.withResolvers<undefined>();
  state.audit.mockImplementation(() => { void trackAuditWrite(written.promise); return written.promise; });
  const { prisma } = await import("@/lib/db");
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

  const stop = process.listeners("SIGTERM").find((listener) => !initialProcessListeners.get("SIGTERM")!.includes(listener))!;
  stop("SIGTERM");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(prisma.$disconnect).not.toHaveBeenCalled();
  written.resolve(undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(prisma.$disconnect).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  exit.mockRestore();

  const closings = state.audit.mock.calls.filter(([, action]) => action === "server.ssh.closed");
  expect(closings).toHaveLength(2);
  for (const call of closings) expect(call).toEqual(["gw-user", "server.ssh.closed", { serverId: "gw-server", reason: "gateway_shutdown" }, undefined, "gw-team"]);
  for (const socket of [kept, plain]) {
    // The browser is told why, and reconnects on its own once the gateway is back.
    expect(frames(socket).find((frame) => frame.type === "closed")).toEqual({ type: "closed", data: "The terminal gateway is restarting. The terminal will reconnect on its own.", reason: "lost" });
  }
  expect(state.streams.every((stream) => stream.close.mock.calls.length > 0)).toBe(true);
});
