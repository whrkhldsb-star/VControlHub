// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * A live terminal is checked again every interval against the stored server, in the account's customer, with
 * connect access. A customer host is pinned to the address resolved when the shell opened: DNS that rotates
 * between round-robin records must not end the shell, a changed endpoint must.
 */
const state = vi.hoisted(() => ({
  connection: undefined as unknown as (...args: unknown[]) => Promise<void>,
  clients: new Set<{ bufferedAmount: number }>(),
  connectConfigs: [] as unknown[],
  verify: vi.fn(),
  server: vi.fn(),
  scope: vi.fn((session: { currentTeamId: string | null }, capability: string) => ({ customer: session.currentTeamId, capability })),
  resolve: vi.fn(),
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
    connect(config: unknown) { state.connectConfigs.push(config); this.emit("ready"); }
    shell(_options: unknown, callback: (error: null, stream: unknown) => void) {
      callback(null, Object.assign(new Emitter(), { write: vi.fn(), close: vi.fn(), setWindow: vi.fn(), pause: vi.fn(), resume: vi.fn(), writableLength: 0, stderr: new Emitter() }));
    }
    destroy() {}
    end() {}
  } };
});
vi.mock("@/lib/db", () => ({ prisma: { server: { findFirst: state.server, findUnique: async () => ({ teamId: "team" }) }, $disconnect: vi.fn() } }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn(async () => undefined) }));
vi.mock("@/lib/auth/session", () => ({ getSessionCookieName: () => "re_session", verifySessionToken: state.verify, sessionTokenExpiresAt: () => Date.now() + 3_600_000 }));
vi.mock("@/lib/auth/ssh-ws-token", () => ({ verifySshWsHandshakeToken: () => ({ userId: "re-user" }) }));
vi.mock("@/lib/auth/team-scope", () => ({ serverTeamWhere: state.scope }));
vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({ decryptServerPassword: (v: string) => v, decryptSshPrivateKey: (v: string) => v, decryptSshKeyPassphrase: (v: string) => v }));
vi.mock("@/lib/ssh/client", () => ({ createSshConfig: (v: unknown) => v, resolvePinnedCustomerSshHost: state.resolve }));
vi.mock("@/lib/rdp/ws", () => ({ setupRdpWebSocket: () => () => undefined }));
vi.mock("@/lib/settings/runtime", () => ({ getSshTerminalRuntimeConfig: async () => ({ wsHeartbeatIntervalMs: 30_000, sshIdleTimeoutMs: 0 }) }));
vi.mock("@/lib/server/terminal-handover", () => ({ registerTerminalSession: vi.fn(async () => () => {}), closeTerminalRegistry: vi.fn(async () => {}) }));

const customerServer = {
  id: "re-server", enabled: true, origin: "CUSTOMER", operatingSystem: "LINUX", host: "ssh.customer.example", port: 22, username: "ops",
  connectionType: "PASSWORD", password: "fixture-only", sshKey: null, hostKeySha256: "fixture-pin", teamId: "team",
};
const account = { userId: "re-user", username: "re-user", roles: ["operator"], permissions: ["server:ssh"], currentTeamId: "team", mustChangePassword: false };
const initialProcessListeners = new Map<string, ReturnType<typeof process.listeners>>();
beforeEach(() => {
  for (const event of ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"]) initialProcessListeners.set(event, process.listeners(event));
  vi.resetModules();
  vi.useFakeTimers();
  state.clients.clear();
  state.connectConfigs = [];
  for (const mock of [state.verify, state.server, state.resolve]) mock.mockReset();
  state.scope.mockClear();
  vi.stubEnv("SSH_WS_SECRET", "fixture-only");
  vi.stubEnv("SSH_WS_ALLOWED_ORIGINS", "http://127.0.0.1:15430");
  state.verify.mockResolvedValue(account);
  state.server.mockResolvedValue(customerServer);
  state.resolve.mockResolvedValueOnce("198.51.100.1").mockResolvedValue("198.51.100.2");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const [event, listeners] of initialProcessListeners) {
    for (const listener of process.listeners(event)) if (!listeners.includes(listener)) process.removeListener(event, listener);
  }
});

async function connect({ answersPings = true } = {}) {
  await import("@/ssh-ws-proxy");
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), ping: vi.fn(), terminate: vi.fn() });
  socket.close.mockImplementation(() => { socket.readyState = 3; state.clients.delete(socket); socket.emit("close"); });
  if (answersPings) socket.ping.mockImplementation(() => socket.emit("pong"));
  state.clients.add(socket);
  await state.connection(socket, { url: "/ssh?serverId=re-server&handshake=fixture", headers: { origin: "http://127.0.0.1:15430", cookie: "re_session=fixture-cookie" } });
  expect(socket.send.mock.calls.some(([raw]) => String(raw).includes('"type":"connected"'))).toBe(true);
  return socket;
}

it("keeps a customer's shell open while its DNS rotates, and ends it once the stored endpoint changes", async () => {
  const socket = await connect();
  expect(state.connectConfigs).toEqual([expect.objectContaining({ host: "ssh.customer.example", connectHost: "198.51.100.1" })]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(socket.close).not.toHaveBeenCalled();
  // The shell stays on the address it opened with; the recheck does not resolve the name again.
  expect(state.resolve).toHaveBeenCalledOnce();
  state.server.mockResolvedValue({ ...customerServer, port: 2222 });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(socket.close).toHaveBeenCalled();
});

it("looks the server up in the account's customer with connect access, when the shell opens and at every recheck", async () => {
  await connect();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(state.server.mock.calls.length).toBeGreaterThanOrEqual(2);
  for (const [query] of state.server.mock.calls) {
    // The terminal's own selection includes the origin that decides the address pinning.
    expect(query).toMatchObject({ where: { id: "re-server", customer: "team", capability: "connect" }, select: expect.objectContaining({ origin: true }) });
  }
  expect(state.scope.mock.calls.every(([, capability]) => capability === "connect")).toBe(true);
});

it("ends a socket that stops answering pings after several missed intervals, and keeps one that answers", async () => {
  const answering = await connect();
  const silent = await connect({ answersPings: false });
  await vi.advanceTimersByTimeAsync(90_000);
  expect(silent.terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(silent.terminate).toHaveBeenCalled();
  expect(answering.terminate).not.toHaveBeenCalled();
  expect(answering.ping).toHaveBeenCalled();
});

it("ends every shell of the account on a sign-out everywhere, and only that account's", async () => {
  const socket = await connect();
  const { ALL_SESSIONS_TOKEN_HASH, deliverSessionSignout, SESSION_SIGNOUT_MESSAGE_TYPE } = await import("@/lib/ws/session-signout");
  deliverSessionSignout("someone-else", { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: ALL_SESSIONS_TOKEN_HASH });
  expect(socket.close).not.toHaveBeenCalled();
  deliverSessionSignout("re-user", { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: ALL_SESSIONS_TOKEN_HASH });
  expect(socket.close).toHaveBeenCalled();
});

it("opens no shell for a socket that went away while its session was being checked", async () => {
  const pending = Promise.withResolvers<unknown>();
  state.verify.mockReturnValueOnce(pending.promise);
  await import("@/ssh-ws-proxy");
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), ping: vi.fn(), terminate: vi.fn() });
  state.clients.add(socket);
  const opening = state.connection(socket, { url: "/ssh?serverId=re-server&handshake=fixture", headers: { origin: "http://127.0.0.1:15430", cookie: "re_session=fixture-cookie" } });
  socket.readyState = 3;
  state.clients.delete(socket);
  socket.emit("close");
  pending.resolve(account);
  await opening;
  await vi.advanceTimersByTimeAsync(0);
  expect(state.connectConfigs).toEqual([]);
  expect(socket.send.mock.calls.some(([raw]) => String(raw).includes('"type":"connected"'))).toBe(false);
});
