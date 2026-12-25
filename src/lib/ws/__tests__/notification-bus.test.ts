import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const { configMock, createClientMock } = vi.hoisted(() => ({
  configMock: { redis: { url: undefined as string | undefined } },
  createClientMock: vi.fn(),
}));

vi.mock("@/lib/config/env", () => ({ config: configMock }));
// Never let a test touch the real optional redis package.
vi.mock("redis", () => ({ createClient: createClientMock }));

import { getNotificationBus, pgPayload, resetNotificationBusForTests, setNotificationBusClientsForTests, NOTIFICATION_BUS_CHANNEL, type LocalDelivery } from "@/lib/notification/bus";
import { INTERNAL_OPERATION_TASK_EVENT_TYPE, OPERATION_TASK_BUS_TARGET, publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { syncEndpointPathSchema } from "@/lib/sync/path-schema";
import { ALL_SESSIONS_TOKEN_HASH, publishSessionSignout, publishUserSignoutAll, sessionTokenHash } from "../session-signout";

type Listener = (message: string, channel: string) => void;

function makeFakeRedis() {
  const listeners: Listener[] = [];
  const publishes: Array<{ channel: string; message: string }> = [];
  const client = {
    connect: vi.fn(async () => {}),
    publish: vi.fn(async (channel: string, message: string) => {
      publishes.push({ channel, message });
      // Simulate the broker fanning out to all subscribers (including self).
      for (const listener of [...listeners]) listener(message, channel);
    }),
    subscribe: vi.fn(async (_channel: string, listener: Listener) => {
      listeners.push(listener);
    }),
    unsubscribe: vi.fn(async () => {}),
    quit: vi.fn(async () => {}),
    on: vi.fn(),
  };
  return { client, publishes, listeners };
}

const collected: Array<{ userId: string; message: unknown }> = [];
const deliver: LocalDelivery = (userId, message) => collected.push({ userId, message });
const longPath = syncEndpointPathSchema.parse(("/" + "x".repeat(99)).repeat(40));
const syncScope = {
  source: "sync", teamId: "team", ownerUserId: "owner",
  sourceServerId: "source", targetServerId: "target", sourcePath: longPath, targetPath: longPath,
} as const;

beforeEach(() => {
  resetNotificationBusForTests();
  collected.length = 0;
  configMock.redis.url = undefined;
  createClientMock.mockReset();
  createClientMock.mockImplementation(() => { throw new Error("Redis unavailable in test"); });
});

afterEach(async () => {
  await getNotificationBus().stop();
  resetNotificationBusForTests();
});

it.each(["local", "redis"])("preserves complete routing values and sign-out markers over %s", async mode => {
  if (mode === "redis") {
    configMock.redis.url = "redis://127.0.0.1:6379";
    const { client } = makeFakeRedis();
    setNotificationBusClientsForTests(client, client);
  }
  const bus = getNotificationBus();
  await bus.start(deliver);
  const userId = "recipient".repeat(1_000);
  publishOperationTasksUpdated(syncScope);
  publishSessionSignout(userId, "cookie");
  publishUserSignoutAll(userId);
  await vi.waitFor(() => expect(collected).toHaveLength(3));
  expect(collected).toEqual([
    { userId: OPERATION_TASK_BUS_TARGET, message: { type: INTERNAL_OPERATION_TASK_EVENT_TYPE, ...syncScope } },
    { userId, message: { type: "session_signout", tokenHash: sessionTokenHash("cookie") } },
    { userId, message: { type: "session_signout", tokenHash: ALL_SESSIONS_TOKEN_HASH } },
  ]);
});

describe("notification bus (local mode)", () => {
  it("delivers publishes directly to the registered local handler", async () => {
    const bus = getNotificationBus();
    expect(bus.mode).toBe("local");
    await bus.start(deliver);

    bus.publish("u1", { type: "unread_count" });
    expect(collected).toEqual([{ userId: "u1", message: { type: "unread_count" } }]);
  });

  it("drops publishes after stop", async () => {
    const bus = getNotificationBus();
    await bus.start(deliver);
    await bus.stop();
    bus.publish("u1", { type: "unread_count" });
    expect(collected).toEqual([]);
  });
});

describe("notification bus (redis mode)", () => {
  it("sends the same exact nested integers over Redis and PostgreSQL", async () => {
    configMock.redis.url = "redis://127.0.0.1:6379";
    const { client, publishes } = makeFakeRedis();
    createClientMock.mockReturnValue(client);
    const message = { type: "notification", data: { id: "n1", sizes: [BigInt(42), BigInt("-9007199254740993")] } } as const;
    getNotificationBus().publish("u1", message);
    await vi.waitFor(() => expect(publishes).toHaveLength(1));
    const pg = pgPayload("u1", message);
    expect(publishes[0]!.message).toBe(pg);
    expect(JSON.parse(pg!)).toEqual({ userId: "u1", message: { type: "notification", data: { id: "n1", sizes: [42, "-9007199254740993"] } } });
  });

  it("connects and publishes from a standalone worker without start()", async () => {
    configMock.redis.url = "redis://127.0.0.1:6379";
    const { client, publishes } = makeFakeRedis();
    createClientMock.mockReturnValue(client);

    getNotificationBus().publish("worker-user", { type: "unread_count" });

    await vi.waitFor(() => expect(publishes).toHaveLength(1));
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(createClientMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(publishes[0]!.message)).toEqual({
      userId: "worker-user",
      message: { type: "unread_count" },
    });
  });

  it("publishes the first message after a WebSocket instance's Redis startup outage", async () => {
    configMock.redis.url = "redis://127.0.0.1:6379";
    const bus = getNotificationBus();
    await bus.start(deliver);
    const { client, publishes } = makeFakeRedis();
    createClientMock.mockReturnValue(client);

    bus.publish("u-first", { type: "unread_count" });

    expect(collected).toEqual([{ userId: "u-first", message: { type: "unread_count" } }]);
    await vi.waitFor(() => expect(publishes).toHaveLength(1));
    expect(JSON.parse(publishes[0]!.message)).toEqual({
      userId: "u-first",
      message: { type: "unread_count" },
    });
  });

  it("keeps local delivery when the Redis subscription fails", async () => {
    configMock.redis.url = "redis://127.0.0.1:6379";
    const { client, publishes } = makeFakeRedis();
    client.subscribe.mockRejectedValueOnce(new Error("subscription outage"));
    setNotificationBusClientsForTests(client, client);

    const bus = getNotificationBus();
    await expect(bus.start(deliver)).resolves.toBeUndefined();
    bus.publish("u-local", { type: "unread_count" });

    await vi.waitFor(() => expect(publishes).toHaveLength(1));
    expect(collected).toEqual([{ userId: "u-local", message: { type: "unread_count" } }]);
  });

  it("fans out publishes through the channel to the local handler", async () => {
    configMock.redis.url = "redis://127.0.0.1:6379";
    const bus = getNotificationBus();
    expect(bus.mode).toBe("redis");

    // Pre-connected clients skip the real connect path.
    const { client, publishes } = makeFakeRedis();
    setNotificationBusClientsForTests(client, client);

    await bus.start(deliver);
    // start() re-subscribes when subscriber state was replaced.
    expect(client.subscribe).toHaveBeenCalledWith(NOTIFICATION_BUS_CHANNEL, expect.any(Function));

    bus.publish("u2", { type: "notification", data: { id: "n1" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(publishes).toHaveLength(1);
    expect(publishes[0]!.channel).toBe(NOTIFICATION_BUS_CHANNEL);
    expect(JSON.parse(publishes[0]!.message)).toEqual({
      userId: "u2",
      message: { type: "notification", data: { id: "n1" } },
    });
    expect(collected).toEqual([
      { userId: "u2", message: { type: "notification", data: { id: "n1" } } },
    ]);
  });

  it("falls back to local delivery while the publisher is not connected", async () => {
    configMock.redis.url = "redis://127.0.0.1:6379";
    const bus = getNotificationBus();
    setNotificationBusClientsForTests(null, null);
    await bus.start(deliver);

    bus.publish("u3", { type: "unread_count" });
    await new Promise((r) => setTimeout(r, 10));
    expect(collected).toEqual([{ userId: "u3", message: { type: "unread_count" } }]);
  });

  it("falls back to local delivery when a publish rejects", async () => {
    configMock.redis.url = "redis://127.0.0.1:6379";
    const bus = getNotificationBus();
    const failing = { ...makeFakeRedis().client, publish: vi.fn(async () => { throw new Error("outage"); }) };
    setNotificationBusClientsForTests(failing, failing);
    await bus.start(deliver);

    bus.publish("u4", { type: "unread_count" });
    await new Promise((r) => setTimeout(r, 20));
    expect(collected).toEqual([{ userId: "u4", message: { type: "unread_count" } }]);
  });

  it("falls back to local delivery when the publisher cannot connect while subscribed", async () => {
    // Subscribed, so nothing was delivered up front; the publisher's failed
    // connection resolved to null and the message was dropped.
    configMock.redis.url = "redis://127.0.0.1:6379";
    const bus = getNotificationBus();
    const subscriber = makeFakeRedis().client;
    setNotificationBusClientsForTests(null, subscriber);
    await bus.start(deliver);

    bus.publish("u5", { type: "unread_count" });
    await new Promise((r) => setTimeout(r, 20));
    expect(collected).toEqual([{ userId: "u5", message: { type: "unread_count" } }]);
  });

  it("ignores malformed broker payloads instead of throwing", async () => {
    configMock.redis.url = "redis://127.0.0.1:6379";
    const bus = getNotificationBus();
    const { client } = makeFakeRedis();
    setNotificationBusClientsForTests(client, client);
    await bus.start(deliver);

    const listener = (client.subscribe as unknown as Mock).mock.calls[0]![1] as Listener;
    // Malformed / foreign payloads on the channel are dropped silently —
    // neither case may throw or deliver.
    expect(() => listener("{not json", NOTIFICATION_BUS_CHANNEL)).not.toThrow();
    expect(() => listener(JSON.stringify({ noUserId: true }), NOTIFICATION_BUS_CHANNEL)).not.toThrow();
    expect(() => listener(JSON.stringify({ userId: 123, message: {} }), NOTIFICATION_BUS_CHANNEL)).not.toThrow();
    expect(collected).toEqual([]);

    // A well-formed payload still delivers after the malformed ones.
    listener(JSON.stringify({ userId: "u5", message: { type: "unread_count", count: 5 } }), NOTIFICATION_BUS_CHANNEL);
    expect(collected).toEqual([{ userId: "u5", message: { type: "unread_count", count: 5 } }]);
  });
});

describe("NOTIFY payloads", () => {
  const sync = { type: INTERNAL_OPERATION_TASK_EVENT_TYPE, ...syncScope } as const;

  it("encodes complete sync endpoints or drops the refresh when their UTF-8 bytes exceed the limit", () => {
    const fits = { ...sync, targetPath: "/other" };
    expect(JSON.parse(pgPayload(OPERATION_TASK_BUS_TARGET, fits)!)).toEqual({ userId: OPERATION_TASK_BUS_TARGET, message: fits });
    expect(pgPayload(OPERATION_TASK_BUS_TARGET, sync)).toBeNull();
    expect(pgPayload(OPERATION_TASK_BUS_TARGET, { ...fits, sourcePath: "/" + "界".repeat(3_000) })).toBeNull();
  });

  it("never shortens identifiers or sign-out markers to make an envelope fit", () => {
    const longId = "a".repeat(8_000);
    const small = { ...sync, sourcePath: "/from", targetPath: "/to" };
    for (const field of ["teamId", "ownerUserId", "sourceServerId", "targetServerId"]) {
      expect(pgPayload(OPERATION_TASK_BUS_TARGET, { ...small, [field]: longId })).toBeNull();
    }
    expect(pgPayload(OPERATION_TASK_BUS_TARGET, {
      type: INTERNAL_OPERATION_TASK_EVENT_TYPE, source: "download", teamId: "team", ownerUserId: "owner",
      storageNodeId: longId, targetPath: "",
    })).toBeNull();
    expect(pgPayload("u", { type: "notification", data: { id: longId } })).toBeNull();
    expect(pgPayload(longId, { type: "session_signout", tokenHash: "*" })).toBeNull();
    expect(pgPayload("u", { type: "session_signout", tokenHash: longId })).toBeNull();
  });

  it("leaves a normal full message untouched", () => {
    const message = { type: "notification", data: { id: "n2", title: "Backup finished", message: "ok" } } as const;
    expect(JSON.parse(pgPayload("u1", message)!)).toEqual({ userId: "u1", message });
  });

  it("checks the byte limit against the entire encoded envelope", () => {
    const message = { type: "unread_count" } as const;
    const prefix = "u".repeat(7_900 - Buffer.byteLength(JSON.stringify({ userId: "", message })));
    expect(Buffer.byteLength(pgPayload(prefix, message)!)).toBe(7_900);
    expect(pgPayload(prefix + "u", message)).toBeNull();
  });
});
