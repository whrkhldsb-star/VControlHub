// @vitest-environment node
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  verifySessionTokenMock,
  readUnreadCount,
  getVisibleNotificationForPush,
  startBus,
  getStorageAccessCapabilitiesMock,
  visibleSyncPaths,
} = vi.hoisted(() => ({
  verifySessionTokenMock: vi.fn(),
  readUnreadCount: vi.fn(),
  getVisibleNotificationForPush: vi.fn(),
  startBus: vi.fn<(deliver: (userId: string, message: unknown) => void) => Promise<void>>(),
  getStorageAccessCapabilitiesMock: vi.fn(),
  visibleSyncPaths: vi.fn(),
}));

vi.mock("@/lib/notification/bus", () => ({ getNotificationBus: () => ({ start: startBus, stop: async () => {} }) }));
vi.mock("@/lib/auth/session", () => ({
  getSessionCookieName: () => "test_session",
  verifySessionToken: verifySessionTokenMock,
}));
vi.mock("@/lib/notification/inbox", () => ({
  readUnreadCount,
  getVisibleNotificationForPush,
}));
vi.mock("@/lib/sync/service-crud", () => ({ visibleSyncPaths }));
vi.mock("@/lib/storage/access-control", () => ({
  getStorageAccessCapabilityKey: ({ storageNodeId, relativePath }: { storageNodeId: string; relativePath: string }) =>
    `${storageNodeId}:${relativePath}`,
  getStorageAccessCapabilities: getStorageAccessCapabilitiesMock,
}));

import {
  closeWebSocketServer,
  deliverOperationTasksInvalidation,
  setupWebSocketServer,
} from "../notification-ws";
import { INTERNAL_OPERATION_TASK_EVENT_TYPE, OPERATION_TASK_BUS_TARGET } from "@/lib/notification/operation-task-events";

const servers: ReturnType<typeof createServer>[] = [];
const sockets: WebSocket[] = [];

async function listen() {
  const server = createServer((_req, res) => res.end("ok"));
  servers.push(server);
  setupWebSocketServer(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("TCP listener required");
  return { server, port: address.port };
}

async function connectClient(port: number, cookieToken: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      cookie: `test_session=${cookieToken}`,
    },
  });
  sockets.push(ws);
  const received: unknown[] = [];
  ws.on("message", (buf) => {
    try {
      received.push(JSON.parse(buf.toString()));
    } catch {
      // ignore
    }
  });
  await once(ws, "open");
  await vi.waitFor(() => expect(received).toHaveLength(2));
  received.length = 0;
  return { ws, received };
}

describe("deliverOperationTasksInvalidation per-session authz (INV-WS1..3)", () => {
  beforeEach(() => {
    readUnreadCount.mockReset().mockResolvedValue({ count: 0, asOfUs: 0 });
    getVisibleNotificationForPush.mockReset();
    startBus.mockReset().mockResolvedValue(undefined);
    getStorageAccessCapabilitiesMock.mockReset().mockResolvedValue(new Map());
    visibleSyncPaths.mockReset();
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      ws.terminate();
    }
    closeWebSocketServer();
    await Promise.all(
      servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  });

  it("checks both complete sync paths on every delivery and rejects incomplete or unknown routes", async () => {
    const session = { userId: "owner", currentTeamId: "team", roles: [], permissions: ["task:read", "storage:read"] };
    verifySessionTokenMock.mockResolvedValue(session);
    const { port } = await listen();
    const { ws, received } = await connectClient(port, "token");
    const deliver = startBus.mock.calls[0]![0];
    const endpoints = {
      sourceServerId: "a", targetServerId: "b",
      sourcePath: ("/" + "x".repeat(99)).repeat(40), targetPath: ("/" + "y".repeat(99)).repeat(40),
    };
    const event = { type: INTERNAL_OPERATION_TASK_EVENT_TYPE, source: "sync", teamId: "team", ownerUserId: "owner", ...endpoints };
    const allowed = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    visibleSyncPaths.mockResolvedValue(allowed);
    deliver(OPERATION_TASK_BUS_TARGET, event);
    await vi.waitFor(() => expect(received).toEqual([{ type: "operation_tasks:updated" }]));
    deliver(OPERATION_TASK_BUS_TARGET, event);
    for (const key of Object.keys(endpoints)) {
      deliver(OPERATION_TASK_BUS_TARGET, { ...event, [key]: undefined });
    }
    deliver(OPERATION_TASK_BUS_TARGET, { ...event, source: "unknown" });
    deliver(OPERATION_TASK_BUS_TARGET, { ...event, sourcePath: 42 });
    const nextFrame = once(ws, "message");
    ws.send(JSON.stringify({ type: "ping" }));
    expect(JSON.parse((await nextFrame)[0].toString())).toMatchObject({ type: "pong" });
    expect(visibleSyncPaths.mock.calls).toEqual([[[endpoints], session], [[endpoints], session]]);
    expect(allowed.mock.calls).toEqual([[endpoints], [endpoints]]);
  });

  it("delivers payload-free operation_tasks:updated ONLY to authorized sessions in matching team/owner/storage scope", async () => {
    const sessions: Record<string, Record<string, unknown>> = {
      "tok-owner": {
        userId: "user-owner",
        username: "owner",
        roles: ["operator"],
        permissions: ["task:read", "command:read", "storage:read"],
        currentTeamId: "team-a",
        mustChangePassword: false,
      },
      "tok-peer": {
        userId: "user-peer",
        username: "peer",
        roles: ["operator"],
        permissions: ["task:read", "command:read", "storage:read"],
        currentTeamId: "team-a",
        mustChangePassword: false,
      },
      "tok-other-team": {
        userId: "user-other",
        username: "other",
        roles: ["operator"],
        permissions: ["task:read", "command:read", "team:manage"],
        currentTeamId: "team-b",
        mustChangePassword: false,
      },
      "tok-admin-all": {
        userId: "user-admin",
        username: "admin",
        roles: ["admin"],
        permissions: ["task:read", "command:read", "storage:read", "team:manage"],
        currentTeamId: null,
        mustChangePassword: false,
      },
      "tok-manager-no-storage": {
        userId: "user-mgr",
        username: "mgr",
        roles: ["operator"],
        permissions: ["task:read", "storage:read", "team:manage"],
        currentTeamId: "team-a",
        mustChangePassword: false,
      },
    };
    verifySessionTokenMock.mockImplementation(async (token: string) => sessions[token]);

    const { port } = await listen();
    const owner = await connectClient(port, "tok-owner");
    const peer = await connectClient(port, "tok-peer");
    const otherTeam = await connectClient(port, "tok-other-team");
    const adminAll = await connectClient(port, "tok-admin-all");
    const mgrNoStorage = await connectClient(port, "tok-manager-no-storage");

    // 1. Command event for team-a / user-owner
    await deliverOperationTasksInvalidation({
      type: INTERNAL_OPERATION_TASK_EVENT_TYPE,
      source: "command",
      teamId: "team-a",
      ownerUserId: "user-owner",
    });
    await new Promise((r) => setTimeout(r, 40));

    // Owner & adminAll receive EXACTLY payload-free { type: "operation_tasks:updated" }
    expect(owner.received).toEqual([{ type: "operation_tasks:updated" }]);
    expect(adminAll.received).toEqual([{ type: "operation_tasks:updated" }]);
    // Peer (no team:manage), otherTeam (team-b), mgrNoStorage (no command:read) receive NOTHING
    expect(peer.received).toEqual([]);
    expect(otherTeam.received).toEqual([]);
    expect(mgrNoStorage.received).toEqual([]);

    // 2. Download event with storage ACL denying mgrNoStorage on /secret
    owner.received.length = 0;
    adminAll.received.length = 0;
    getStorageAccessCapabilitiesMock.mockImplementation(async ({ session }: { session: { userId: string } }) => {
      if (session.userId === "user-owner") {
        return new Map([["node-1:secret", { canRead: true }]]);
      }
      return new Map([["node-1:secret", { canRead: false }]]);
    });

    await deliverOperationTasksInvalidation({
      type: INTERNAL_OPERATION_TASK_EVENT_TYPE,
      source: "download",
      teamId: "team-a",
      ownerUserId: "user-owner",
      storageNodeId: "node-1",
      targetPath: "secret",
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(owner.received).toEqual([{ type: "operation_tasks:updated" }]);
    expect(adminAll.received).toEqual([{ type: "operation_tasks:updated" }]);
    expect(mgrNoStorage.received).toEqual([]);

    // 3. Fail-closed when download/sync invalidation omits required storage scope fields
    owner.received.length = 0;
    adminAll.received.length = 0;
    mgrNoStorage.received.length = 0;
    await deliverOperationTasksInvalidation({
      type: INTERNAL_OPERATION_TASK_EVENT_TYPE,
      source: "download",
      teamId: "team-a",
      ownerUserId: "user-owner",
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(owner.received).toEqual([]);
    expect(mgrNoStorage.received).toEqual([]);
    expect(adminAll.received).toEqual([{ type: "operation_tasks:updated" }]);
  });
});
