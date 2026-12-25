import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildItsmConnectionUpdate } from "@/app/itsm/itsm-connection-form";
import type { ItsmConnectionRecord } from "@/lib/itsm/types";

const { db, outbox, guard } = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    db: {
      $queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
      alertRule: { findFirst: fn(), findUnique: fn() },
      alertIncident: { findMany: fn() },
      itsmEvent: { findFirst: fn(), findMany: fn(), findUnique: fn(), update: fn() },
      team: { findFirst: fn(), findMany: fn() },
      user: { findMany: fn() },
      server: { findMany: fn() },
      userServerAccess: { findFirst: fn() },
    },
    outbox: {
      scheduleDelivery: vi.fn(), lockOutboundStream: vi.fn(), readTicketSnapshot: vi.fn(),
      enqueueTicketEvent: vi.fn(), listOutboundBacklog: vi.fn(), eventsWithQueuedDelivery: vi.fn(),
    },
    guard: { session: null as unknown },
    audit: vi.fn(),
  };
});

const operator = { userId: "u_ops", username: "ops", roles: ["operator" as const], mustChangePassword: false, currentTeamId: "team_a" };

beforeEach(() => {
  vi.clearAllMocks();
  for (const group of Object.values(db)) {
    if (typeof group === "function") (group as ReturnType<typeof vi.fn>).mockReset();
    else for (const method of Object.values(group)) method.mockReset();
  }
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(db));
  db.$queryRaw.mockResolvedValue([]);
  outbox.eventsWithQueuedDelivery.mockResolvedValue(new Set());
  outbox.listOutboundBacklog.mockResolvedValue(new Map());
  guard.session = operator;
});

describe("S4-P2-7: an ITSM connection is edited without retyping what it already holds", () => {
  const connection: ItsmConnectionRecord = {
    id: "conn_1", name: "Ops hook", provider: "generic_webhook", direction: "bidirectional", enabled: true,
    config: { webhookConfigured: true, webhookHost: "hooks.example.com", idempotentDelivery: true, defaultPriority: "HIGH", defaultCategory: "infra", createOnInbound: false, workspace: "ops" },
    hasCredentials: true, teamId: "team_a", lastOutboundAt: null, lastInboundAt: null, lastError: null, createdById: "u1",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const blank = { name: "Ops hook v2", provider: "generic_webhook" as const, direction: "outbound" as const, webhookUrl: "", chatId: "", webhookSecret: "", botToken: "", workspace: "ops", createOnInbound: false,
    defaultPriority: "HIGH", defaultCategory: "infra" };

  it("sends no secret that was left blank, and gives back the settings the form does not show", () => {
    expect(buildItsmConnectionUpdate(connection, blank)).toEqual({
      name: "Ops hook v2",
      direction: "outbound",
      // No `credentials`, no `webhookUrl`: the API keeps what is stored.
      config: { idempotentDelivery: true, defaultPriority: "HIGH", defaultCategory: "infra", workspace: "ops", createOnInbound: false },
    });
  });

  it("replaces inbound defaults and allows clearing both fields", () => {
    expect(buildItsmConnectionUpdate(connection, { ...blank, defaultPriority: "LOW", defaultCategory: " help " }))
      .toMatchObject({ config: { defaultPriority: "LOW", defaultCategory: "help" } });
    const cleared = buildItsmConnectionUpdate(connection, { ...blank, defaultPriority: "", defaultCategory: "" });
    expect(cleared.config).not.toHaveProperty("defaultPriority");
    expect(cleared.config).not.toHaveProperty("defaultCategory");
  });

  it("rotates exactly the secret that was typed", () => {
    const body = buildItsmConnectionUpdate(connection, { ...blank, webhookSecret: " new-secret ", webhookUrl: " https://hooks.example.com/v2 " });
    expect(body.credentials).toEqual({ webhookSecret: "new-secret" });
    expect(body.config).toMatchObject({ webhookUrl: "https://hooks.example.com/v2" });
    // A bot token typed into a webhook connection's hidden field is not sent.
    expect(buildItsmConnectionUpdate(connection, { ...blank, botToken: "123:abc" })).not.toHaveProperty("credentials");
    expect(buildItsmConnectionUpdate({ ...connection, provider: "telegram" }, { ...blank, botToken: "123:abc", chatId: "-100" }))
      .toMatchObject({ credentials: { botToken: "123:abc" }, config: { chatId: "-100" } });
  });
});
