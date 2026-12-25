// @vitest-environment node
import { createServer } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { verifySessionTokenMock, readUnreadCount, getVisibleNotificationForPush, startBus } = vi.hoisted(() => ({
  verifySessionTokenMock: vi.fn(),
  readUnreadCount: vi.fn(),
  getVisibleNotificationForPush: vi.fn(),
  startBus: vi.fn<(deliver: (userId: string, message: unknown) => void) => Promise<void>>(),
}));
vi.mock("@/lib/notification/bus", () => ({ getNotificationBus: () => ({ start: startBus, stop: async () => {} }) }));
vi.mock("@/lib/auth/session", () => ({
  getSessionCookieName: () => "test_session",
  verifySessionToken: verifySessionTokenMock,
}));
// A connection reads the stored unread count. Unmocked, that queried the real
// database and its error was logged after the file had finished, which failed
// runs intermittently ("Closing rpc while onUserConsoleLog was pending").
vi.mock("@/lib/notification/inbox", () => ({
  readUnreadCount, getVisibleNotificationForPush,
}));

import { AuthError } from "@/lib/errors";
import { SESSION_SIGNOUT_MESSAGE_TYPE, sessionTokenHash } from "../session-signout";
import {
  closeWebSocketServer,
  getWsServer,
  recheckSocketSessions,
  setupWebSocketServer,
} from "../notification-ws";

const servers: ReturnType<typeof createServer>[] = [];
async function listen() {
  const server = createServer((_request, response) => response.end("ready"));
  servers.push(server);
  setupWebSocketServer(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("TCP listener required");
  return { server, port: address.port };
}

describe("notification WebSocket lifecycle", () => {
  beforeEach(() => {
    verifySessionTokenMock.mockReset().mockResolvedValue({ userId: "user-1" });
    readUnreadCount.mockReset().mockResolvedValue({ count: 0, asOfUs: 0 });
    getVisibleNotificationForPush.mockReset();
    startBus.mockReset().mockResolvedValue(undefined);
  });
  afterEach(async () => {
    closeWebSocketServer();
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  it("clears the shared server instance during shutdown", () => {
    const server = createServer();
    setupWebSocketServer(server);

    expect(getWsServer()).not.toBeNull();
    closeWebSocketServer();
    expect(getWsServer()).toBeNull();
  });

  it("detaches upgrades on shutdown and attaches only one handler after reinitialization", () => {
    const server = createServer();
    setupWebSocketServer(server);
    expect(server.listenerCount("upgrade")).toBe(1);
    closeWebSocketServer();
    expect(server.listenerCount("upgrade")).toBe(0);
    setupWebSocketServer(server);
    expect(server.listenerCount("upgrade")).toBe(1);
  });

  it("refuses a forced password change at upgrade and at the next session recheck", async () => {
    const { port } = await listen();
    const dial = () => new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
    verifySessionTokenMock.mockResolvedValueOnce({ userId: "user-1", mustChangePassword: true });
    const refused = dial();
    refused.on("error", () => {});
    await new Promise(resolve => refused.once("close", resolve));
    expect(readUnreadCount).not.toHaveBeenCalled();
    const existing = dial();
    await once(existing, "open");
    verifySessionTokenMock.mockResolvedValueOnce({ userId: "user-1", mustChangePassword: true });
    const closed = once(existing, "close");
    await recheckSocketSessions(0);
    await closed;
  });

  it("bounds pending verifications from one peer until the database replies", async () => {
    const { port } = await listen();
    const session = Promise.withResolvers<{ userId: string }>();
    verifySessionTokenMock.mockReturnValue(session.promise);
    const dial = () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
      ws.on("error", () => {});
      return ws;
    };
    const clients = Array.from({ length: 8 }, dial);
    try {
      await vi.waitFor(() => expect(verifySessionTokenMock).toHaveBeenCalledTimes(8));
      const denied = dial();
      await new Promise<void>(resolve => denied.once("close", () => resolve()));
      expect(verifySessionTokenMock).toHaveBeenCalledTimes(8);
    } finally {
      session.resolve({ userId: "user-1" });
      for (const client of clients) client.terminate();
    }
    await vi.waitFor(() => expect(getWsServer()!.clients.size).toBe(0));
    const next = dial();
    try { await once(next, "open"); } finally { next.terminate(); }
  });

  it("admits only the final available socket when two authorizations finish together", async () => {
    const { port } = await listen();
    const sessions = Promise.withResolvers<{ userId: string }>();
    verifySessionTokenMock.mockReturnValue(sessions.promise);
    const instance = getWsServer()!;
    const occupied = Array.from({ length: 199 }, () => ({} as WebSocket));
    for (const socket of occupied) instance.clients.add(socket);
    try {
      const connectClient = () => new Promise<boolean>(resolve => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
        socket.on("error", () => resolve(false));
        socket.once("open", () => resolve(true));
      });
      const pending = [connectClient(), connectClient()];
      await vi.waitFor(() => expect(verifySessionTokenMock).toHaveBeenCalledTimes(2));
      sessions.resolve({ userId: "user-1" });
      expect((await Promise.all(pending)).sort()).toEqual([false, true]);
      expect(instance.clients.size).toBe(200);
    } finally {
      for (const socket of occupied) instance.clients.delete(socket);
    }
  });

  it("rejects a malformed upgrade URL without disrupting the HTTP listener", async () => {
    const { port } = await listen();
    const socket = connect(port, "127.0.0.1");
    await once(socket, "connect");
    let response = "";
    socket.on("data", (data) => { response += data.toString(); });
    const closed = once(socket, "close");
    socket.write("GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    await closed;
    expect(response).toContain("400 Bad Request");
    expect(verifySessionTokenMock).not.toHaveBeenCalled();
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe("ready");
  });

  it("does not complete an in-flight authentication against a replacement WebSocket server", async () => {
    const { server, port } = await listen();
    let finish!: (value: unknown) => void;
    verifySessionTokenMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
    client.on("error", () => {});
    const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    await vi.waitFor(() => expect(verifySessionTokenMock).toHaveBeenCalled());
    closeWebSocketServer();
    setupWebSocketServer(server);
    const onConnection = vi.fn();
    getWsServer()!.on("connection", onConnection);
    finish({ userId: "user-1" });
    await closed;
    expect(onConnection).not.toHaveBeenCalled();
  });

  it("rejects an upgrade from the opaque null origin before touching the session", async () => {
    const { port } = await listen();
    // A sandboxed iframe or file:// page sends "Origin: null"; it is never this site.
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: "null", headers: { cookie: "test_session=valid" } });
    client.on("error", () => {});
    const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    await closed;
    expect(verifySessionTokenMock).not.toHaveBeenCalled();
  });

  it("rejects upgrades that try to authenticate via the query string", async () => {
    const { port } = await listen();
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws?token=valid`);
    client.on("error", () => {});
    const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    await closed;
    // The token-in-URL fallback is gone: the credential must ride the
    // HttpOnly cookie, where proxies/logs/Referer cannot capture it.
    expect(verifySessionTokenMock).not.toHaveBeenCalled();
  });

  it("authenticates, responds to heartbeats, broadcasts and releases the connection", async () => {
    const { port } = await listen();
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
    const received: Array<Record<string, unknown>> = [];
    client.on("message", (data) => received.push(JSON.parse(data.toString())));
    await vi.waitFor(() => expect(received).toEqual([
      { type: "connected", userId: "user-1" }, { type: "unread_count", count: 0, asOfUs: 0 },
    ]));
    const pong = once(client, "message");
    client.send(JSON.stringify({ type: "ping" }));
    expect(JSON.parse((await pong)[0].toString())).toMatchObject({ type: "pong" });
    const broadcast = once(client, "message");
    readUnreadCount.mockResolvedValueOnce({ count: 2, asOfUs: 20 });
    startBus.mock.calls[0]![0]("user-1", { type: "unread_count", count: 19, asOfUs: 10 });
    expect(JSON.parse((await broadcast)[0].toString())).toEqual({ type: "unread_count", count: 2, asOfUs: 20 });
    const closed = once(client, "close");
    client.close();
    await closed;
    await vi.waitFor(() => expect(getWsServer()!.clients.size).toBe(0));
  });

  it.each([
    { format: "compact", notice: { id: "current" }, badge: { type: "unread_count" } },
    {
      format: "full", notice: { id: "current", title: "Stale", message: "Former team", teamId: "team-a" },
      badge: { type: "unread_count", count: 100, asOfUs: "9999999999999999" },
    },
  ])("reads live content and database time for $format bus messages only while connected", async ({ notice, badge }) => {
    const { port } = await listen();
    const deliver = startBus.mock.calls[0]![0];
    const announce = () => {
      deliver("user-1", { type: "notification", data: notice });
      deliver("user-1", badge);
    };
    announce();
    expect(readUnreadCount).not.toHaveBeenCalled();
    expect(getVisibleNotificationForPush).not.toHaveBeenCalled();

    const dial = () => new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
    const client = dial();
    const received: unknown[] = [];
    client.on("message", data => received.push(JSON.parse(data.toString())));
    await vi.waitFor(() => expect(received).toHaveLength(2));
    readUnreadCount.mockClear().mockResolvedValueOnce({ count: 1, asOfUs: "9007199254740993" });
    const visible = { id: "current", title: "Current", message: "Read this", teamId: "team-b", createdAt: new Date().toISOString() };
    getVisibleNotificationForPush.mockResolvedValueOnce(visible);
    announce();
    await vi.waitFor(() => expect(received.slice(2)).toEqual([
      { type: "notification", data: visible }, { type: "unread_count", count: 1, asOfUs: "9007199254740993" },
    ]));
    expect(getVisibleNotificationForPush.mock.calls).toEqual([["user-1", "current"]]);
    expect(readUnreadCount.mock.calls).toEqual([["user-1"]]);

    const closed = once(client, "close");
    client.close();
    await closed;
    await vi.waitFor(() => expect(getWsServer()!.clients.size).toBe(0));
    announce();
    expect(getVisibleNotificationForPush).toHaveBeenCalledOnce();
    expect(readUnreadCount).toHaveBeenCalledOnce();
    readUnreadCount.mockResolvedValueOnce({ count: 2, asOfUs: "9007199254740994" });
    const reconnected = dial();
    const frames: unknown[] = [];
    reconnected.on("message", data => frames.push(JSON.parse(data.toString())));
    await vi.waitFor(() => expect(frames).toEqual([
      { type: "connected", userId: "user-1" }, { type: "unread_count", count: 2, asOfUs: "9007199254740994" },
    ]));
  });

  it("checks delayed bus notifications against the recipient's current inbox before sending to sockets", async () => {
    const { port } = await listen();
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
    const received: Array<Record<string, unknown>> = [];
    client.on("message", (data) => received.push(JSON.parse(data.toString())));
    await vi.waitFor(() => expect(received).toHaveLength(2));

    const deliver = startBus.mock.calls[0]![0];
    const visible = { id: "current", title: "Current", message: "Read this", teamId: "team-b", createdAt: new Date().toISOString() };
    getVisibleNotificationForPush.mockResolvedValueOnce(null).mockResolvedValueOnce(visible);
    deliver("no-local-sockets", { type: "notification", data: { id: "away" } });
    deliver("user-1", { type: "notification", data: { title: "missing id" } });
    deliver("user-1", { type: "notification", data: { id: "old", title: "Former customer" } });
    deliver("user-1", { type: "notification", data: { id: "current", title: "Stale title" } });

    await vi.waitFor(() => expect(received.slice(2)).toEqual([{ type: "notification", data: visible }]));
    expect(getVisibleNotificationForPush.mock.calls).toEqual([["user-1", "old"], ["user-1", "current"]]);
  });

  it("cuts a socket off at the next re-check once its session is no longer valid, but not when the check itself fails", async () => {
    const { port } = await listen();
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
    await once(client, "message");
    verifySessionTokenMock.mockRejectedValueOnce(new Error("database restarting"));
    await recheckSocketSessions(0);
    expect(client.readyState).toBe(WebSocket.OPEN);
    verifySessionTokenMock.mockRejectedValueOnce(new AuthError("Session token expired"));
    const closed = once(client, "close");
    await recheckSocketSessions(0);
    await closed;
    await vi.waitFor(() => expect(getWsServer()!.clients.size).toBe(0));
  });

  it("drops only the sockets of a cookie signed out on its device, and pushes nothing for it", async () => {
    const { port } = await listen();
    const open = async (cookie: string) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
      const received: unknown[] = [];
      client.on("message", (data) => received.push(JSON.parse(data.toString())));
      await vi.waitFor(() => expect(received).toHaveLength(2));
      return { client, received };
    };
    const signedOut = await open("test_session=valid");
    const otherDevice = await open("test_session=other-device");
    const deliver = startBus.mock.calls[0]![0];
    const closed = once(signedOut.client, "close");
    deliver("user-1", { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: sessionTokenHash("valid") });
    await closed;
    expect(otherDevice.client.readyState).toBe(WebSocket.OPEN);
    expect(otherDevice.received).toHaveLength(2);
    // A digest of another user's cookie closes nothing here.
    deliver("user-2", { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: sessionTokenHash("other-device") });
    deliver("user-1", { type: SESSION_SIGNOUT_MESSAGE_TYPE });
    deliver("user-1", { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: "**" });
    const pong = once(otherDevice.client, "message");
    otherDevice.client.send(JSON.stringify({ type: "ping" }));
    expect(JSON.parse((await pong)[0].toString())).toMatchObject({ type: "pong" });
    const signedOutEverywhere = once(otherDevice.client, "close");
    deliver("user-1", { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: "*" });
    await signedOutEverywhere;
    expect(otherDevice.received).toHaveLength(3);
  });

  it("believes X-Forwarded-Host for the origin check only behind a trusted proxy", async () => {
    const { port } = await listen();
    const dial = () => new Promise<boolean>((resolve) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        origin: "https://attacker.example",
        headers: { cookie: "test_session=valid", "x-forwarded-host": "attacker.example" },
      });
      client.on("error", () => resolve(false));
      client.once("open", () => { client.terminate(); resolve(true); });
    });
    vi.stubEnv("TRUSTED_PROXY_HOPS", "0");
    try {
      expect(await dial()).toBe(false);
      expect(verifySessionTokenMock).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
    // One trusted hop (the shipped Caddy layout): the proxy set the header, the comparison follows it.
    expect(await dial()).toBe(true);
  });

  it("keeps one user to ten sockets by dropping the oldest", async () => {
    const { port } = await listen();
    const clients: WebSocket[] = [];
    for (let i = 0; i < 11; i += 1) {
      const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
      clients.push(client);
      await once(client, "message");
    }
    await vi.waitFor(() => expect(clients[0]!.readyState).toBe(WebSocket.CLOSED));
    expect(clients.slice(1).every((client) => client.readyState === WebSocket.OPEN)).toBe(true);
    clients.forEach((client) => client.terminate());
  });

  it("closes an oversized incoming message with code 1009", async () => {
    const { port } = await listen();
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "test_session=valid" } });
    await once(client, "message");
    const closed = once(client, "close");
    client.send("x".repeat(16 * 1024 + 1));
    expect((await closed)[0]).toBe(1009);
  });
});
