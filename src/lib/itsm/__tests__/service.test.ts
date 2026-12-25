/**
 * ITSM adapters + service unit tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const connectionStore = new Map<string, Record<string, unknown>>();
const eventStore = new Map<string, Record<string, unknown>>();
const ticketStore = new Map<string, Record<string, unknown>>();
let seq = 0;
let forcedEventCreateError: (Error & { code: string }) | null = null;
/** Fail the next createTicket (a transient business failure). */
let failNextTicketCreate = false;
/** Fail the next event update that writes a final ok/ignored status. */
let failNextConnectionAcknowledgment = false;

function reset() {
  connectionStore.clear();
  eventStore.clear();
  ticketStore.clear();
  seq = 0;
  forcedEventCreateError = null;
  failNextTicketCreate = false;
  failNextConnectionAcknowledgment = false;
}

const deletedTeams = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/db", async () => {
  const prisma: Record<string, unknown> = {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = Array.isArray(strings) ? strings.join("") : "";
      if (sql.includes("FROM itsm_connections")) {
        const [id, direction, provider, teamId, enc] = values;
        const row = connectionStore.get(String(id));
        return row?.enabled && row.direction === direction && row.provider === provider && row.teamId === teamId && row.credentialsEnc === enc ? [{ config: row.config }] : [];
      }
      if (sql.includes("FROM teams")) {
        const teamId = typeof values[0] === "string" ? values[0] : "";
        if (!teamId || deletedTeams.has(teamId)) return [];
        return [{ id: teamId, name: teamId, slug: teamId, deletedAt: null }];
      }
      return [];
    }),
    // A distinct client per transaction, backed by the same in-memory stores.
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => {
      const events = prisma.itsmEvent as { update: (args: unknown) => unknown };
      return callback({ ...prisma, itsmEvent: { ...events, update: vi.fn((args: unknown) => events.update(args)) } });
    }),
    itsmConnection: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        seq += 1;
        const row = {
          id: `conn_${seq}`,
          lastOutboundAt: null,
          lastInboundAt: null,
          lastError: null,
          teamId: null,
          createdAt: new Date("2026-07-01T00:00:00Z"),
          updatedAt: new Date("2026-07-01T00:00:00Z"),
          credentialsEnc: "",
          ...data,
        };
        connectionStore.set(row.id as string, row);
        return row;
      }),
      findMany: vi.fn(async () => Array.from(connectionStore.values())),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => connectionStore.get(where.id) ?? null),
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => connectionStore.get(where.id) ?? null),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        if (failNextConnectionAcknowledgment && data.lastInboundAt && data.lastError === null) {
          failNextConnectionAcknowledgment = false;
          throw new Error("event store unavailable");
        }
        const prev = connectionStore.get(where.id);
        if (!prev) throw new Error("missing");
        const next = { ...prev, ...data, updatedAt: new Date("2026-07-02T00:00:00Z") };
        connectionStore.set(where.id, next);
        return next;
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const prev = connectionStore.get(where.id);
          if (!prev) return { count: 0 };
          if (failNextConnectionAcknowledgment && data.lastInboundAt && data.lastError === null) {
            failNextConnectionAcknowledgment = false;
            throw new Error("event store unavailable");
          }
          connectionStore.set(where.id, {
            ...prev,
            ...data,
            updatedAt: new Date("2026-07-02T00:00:00Z"),
          });
          return { count: 1 };
        },
      ),
      deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        const existed = connectionStore.delete(where.id);
        return { count: existed ? 1 : 0 };
      }),
    },
    // Deleted customers: none unless a test marks one.
    // The archived customers: counted or found by id, and listed.
    team: {
      count: vi.fn(async ({ where }: { where: { id: string } }) => (deletedTeams.has(where.id) ? 1 : 0)),
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => (deletedTeams.has(where.id) ? { id: where.id } : null)),
      findMany: vi.fn(async () => [...deletedTeams].map((id) => ({ id }))),
    },
    itsmEvent: {
      updateMany: vi.fn(async ({ where, data }) => {
        const current = eventStore.get(where.id);
        if (current && where.status.in.includes(current.status)) eventStore.set(where.id, { ...current, ...data });
        return { count: Number(Boolean(current)) };
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (forcedEventCreateError) {
          const error = forcedEventCreateError;
          forcedEventCreateError = null;
          throw error;
        }
        seq += 1;
        const row: Record<string, unknown> = {
          id: `evt_${seq}`,
          createdAt: new Date("2026-07-01T01:00:00Z"),
          payload: {},
          errorMessage: null,
          externalId: null,
          ticketId: null,
          connectionId: null,
          ...data,
        };
        // simulate unique (connectionId, externalId)
        if (row.externalId) {
          for (const existing of eventStore.values()) {
            if (
              existing.connectionId === row.connectionId &&
              existing.externalId === row.externalId
            ) {
              const err = new Error("Unique constraint failed") as Error & { code: string };
              err.code = "P2002";
              // Make instanceof check work via Prisma mock path — service catches PrismaClientKnownRequestError
              Object.setPrototypeOf(err, Object.getPrototypeOf(err));
              throw Object.assign(err, { name: "PrismaClientKnownRequestError" });
            }
          }
        }
        eventStore.set(row.id as string, row);
        return row;
      }),
      findMany: vi.fn(async ({ where }: { where?: { connectionId?: string; ticketId?: string } }) => {
        let rows = Array.from(eventStore.values());
        if (where?.connectionId) rows = rows.filter((r) => r.connectionId === where.connectionId);
        if (where?.ticketId) rows = rows.filter((r) => r.ticketId === where.ticketId);
        return rows;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const prev = eventStore.get(where.id);
        if (!prev) throw new Error("missing event");
        const next = { ...prev, ...data };
        eventStore.set(where.id, next);
        return next;
      }),
      findFirst: vi.fn(async ({ where }: { where: { id?: string; connectionId?: string | null; externalId?: string } }) => {
        if (where.id) return eventStore.get(where.id) ?? null;
        return (
          Array.from(eventStore.values()).find(
            (r) =>
              r.connectionId === where.connectionId &&
              r.externalId === where.externalId,
          ) ?? null
        );
      }),
    },
    ticket: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ticketStore.get(where.id) ?? null),
      findFirst: vi.fn(async ({ where }: { where: { id: string;
            teamId?: string | null; OR?: Array<{ teamId: string | null }>; } }) => {
        const row = ticketStore.get(where.id);
        if (!row) return null;
        if (
              "teamId" in where &&
            ((row.teamId as string | null) ?? null) !== where.teamId
          )
            return null;
          if (where.OR) {
          const allowed = new Set(where.OR.map((c) => c.teamId));
          if (!allowed.has((row.teamId as string | null) ?? null)) return null;
        }
        return row;
      }),
    },
  };
  return { prisma };
});

vi.mock("@/lib/crypto/service", () => ({
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => {
    if (!s.startsWith("enc:")) throw new Error("bad");
    return s.slice(4);
  },
  isEncrypted: (s: string) => s.startsWith("enc:"),
}));

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));

vi.mock("@/lib/ticket/service", () => ({
  createTicket: vi.fn(async (input: {
    title: string;
    description: string;
    createdBy: string;
    session?: { currentTeamId: string | null };
  }) => {
    if (failNextTicketCreate) {
      failNextTicketCreate = false;
      throw new Error("ticket store temporarily unavailable");
    }
    seq += 1;
    const row = {
      id: `tk_${seq}`,
      title: input.title,
      description: input.description,
      status: "OPEN",
      priority: "NORMAL",
      category: null,
      createdBy: input.createdBy,
      teamId: input.session?.currentTeamId ?? null,
    };
    ticketStore.set(row.id, row);
    return row;
  }),
  updateTicketStatus: vi.fn(async ({ id, status }: { id: string; status: string }) => {
    const prev = ticketStore.get(id);
    if (!prev) throw new Error("missing ticket");
    const next = { ...prev, status };
    ticketStore.set(id, next);
    return next;
  }),
  addTicketComment: vi.fn(async ({ ticketId, body }: { ticketId: string; body: string }) => ({
    id: `c_${++seq}`,
    ticketId,
    body,
  })),
}));

vi.mock("@/lib/security/webhook-url", () => ({
  validateWebhookUrlSyntax: (value: string) => {
    if (!value.startsWith("https://")) return { ok: false as const, error: "Webhook URL must use https://" };
    return { ok: true as const, url: value };
  },
  fetchWebhookSafely: vi.fn(async () => ({
    ok: true as const,
    response: {
      ok: true,
      status: 200,
      text: async () => '{"ok":true}',
    },
  })),
}));

import { createHmac } from "node:crypto";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { addTicketComment, updateTicketStatus } from "@/lib/ticket/service";

import {
  createItsmConnection,
  handleInboundWebhook,
  listItsmConnections,
  testItsmConnection,
  updateItsmConnection,
} from "../service";
import { decryptCredentials, moveConfigSecretsIntoCredentials, recordEvent, resolveRuntimeConfig } from "../service-internals";

describe("ITSM service", () => {
  beforeEach(() => {
    reset();
    vi.clearAllMocks();
  });
  afterEach(() => {
    reset();
  });

  it("creates and lists connections without leaking credentials", async () => {
    const created = await createItsmConnection(
      {
        name: "Ops webhook",
        provider: "generic_webhook",
        direction: "bidirectional",
        credentials: { webhookSecret: "abc" },
        config: { webhookUrl: "https://hooks.example.com/x", createOnInbound: true },
      },
      { userId: "user1", roles: ["admin"], currentTeamId: "team_ops" },
    );
    expect(created.name).toBe("Ops webhook");
    expect(created.hasCredentials).toBe(true);
    expect((created as { credentials?: unknown }).credentials).toBeUndefined();
    const list = await listItsmConnections();
    expect(list).toHaveLength(1);
  });

  it("rejects outbound create without webhookUrl", async () => {
    await expect(
      createItsmConnection({
        name: "bad",
        provider: "slack",
        direction: "outbound",
        config: {},
      }),
    ).rejects.toThrow();
  });

  it("rejects telegram outbound create without chatId", async () => {
    await expect(
      createItsmConnection({
        name: "tg-bad",
        provider: "telegram",
        direction: "outbound",
        credentials: { botToken: "123:ABC" },
        config: {},
      }),
    ).rejects.toThrow();
  });

  it("revalidates readiness when an inbound connection becomes outbound", async () => {
    const conn = await createItsmConnection({
      name: "Inbound only",
      provider: "slack",
      direction: "inbound",
      credentials: { webhookSecret: "secret" },
      config: {},
    });

    await expect(
      updateItsmConnection(conn.id, { direction: "outbound" }),
    ).rejects.toThrow();
  });

  it("validates effective inbound credentials on direction changes and re-enabling a connection", async () => {
    const conn = await createItsmConnection({ name: "Slack", provider: "slack", direction: "outbound", config: { webhookUrl: "https://example.com/hooks" } });
    await expect(updateItsmConnection(conn.id, { direction: "bidirectional" })).rejects.toThrow();
    await updateItsmConnection(conn.id, { direction: "bidirectional", enabled: false });
    await expect(updateItsmConnection(conn.id, { enabled: true })).rejects.toThrow();
    expect(await updateItsmConnection(conn.id, { enabled: true, credentials: { signingSecret: "native" } })).toMatchObject({ enabled: true });
  });

  it.each([true, false])("refuses to run or edit a connection whose config still holds its webhook URL or a private header (enabled=%s)", async enabled => {
    const webhookUrl = "https://example.com/hooks/old";
    const conn = await createItsmConnection({ name: "Older", provider: "slack", direction: "outbound", config: { webhookUrl } });
    const existing = connectionStore.get(conn.id)!;
    connectionStore.set(conn.id, {
      ...existing, enabled, credentialsEnc: "",
      config: { webhookUrl, headers: { Authorization: "old-token", "X-Team": "support" } },
    });
    await expect(updateItsmConnection(conn.id, { name: "Renamed", config: { createOnInbound: true } })).rejects.toThrow(t("backend.itsm.configHoldsSecrets"));
    expect(() => resolveRuntimeConfig({ headers: { "X-Api-Key": "k" } }, {})).toThrow(t("backend.itsm.configHoldsSecrets"));
    expect(connectionStore.get(conn.id)!.config).toMatchObject({ webhookUrl });
  });

  it("moves a webhook URL and private headers out of the config into the credentials as the runtime merged them", () => {
    const config = { webhookUrl: "https://example.com/hooks/config", headers: { Authorization: "config-token", "X-Api-Key": "config-key", "X-Team": "support" }, createOnInbound: true };
    expect(moveConfigSecretsIntoCredentials({ createOnInbound: true, headers: { "X-Team": "support" } }, {})).toBeNull();
    expect(moveConfigSecretsIntoCredentials(config, {})).toEqual({
      config: { createOnInbound: true, headers: { "X-Team": "support" }, webhookConfigured: true, webhookHost: "example.com", secretHeaderNames: ["Authorization", "X-Api-Key"] },
      credentials: { webhookUrl: config.webhookUrl, secretHeaders: { Authorization: "config-token", "X-Api-Key": "config-key" } },
    });
    // The credentials already held a URL and an Authorization header: they win, as they did at run time.
    const moved = moveConfigSecretsIntoCredentials(config, { signingSecret: "s", webhookUrl: "https://hooks.example.net/sealed", secretHeaders: { Authorization: "sealed-token" } })!;
    expect(moved.credentials).toEqual({
      signingSecret: "s", webhookUrl: "https://hooks.example.net/sealed", secretHeaders: { Authorization: "sealed-token", "X-Api-Key": "config-key" },
    });
    expect(moved.config).toMatchObject({ webhookHost: "hooks.example.net", headers: { "X-Team": "support" } });
    expect(resolveRuntimeConfig(moved.config, moved.credentials)).toMatchObject({
      webhookUrl: "https://hooks.example.net/sealed", headers: { "X-Team": "support", Authorization: "sealed-token", "X-Api-Key": "config-key" },
    });
  });

  it.each([["slack", true], ["slack", false], ["feishu", true], ["feishu", false]] as const)(
  "requires and rotates the signing key on an address change for %s (shared=%s)", async (provider, shared) => {
    const conn = await createItsmConnection({
      name: "Hooks", provider, direction: "bidirectional", credentials: shared ? { webhookSecret: "old" } : { signingSecret: "old" },
      config: { webhookUrl: "https://example.com/old" },
    });
    const config = { webhookUrl: "https://example.com/new" };
    await expect(updateItsmConnection(conn.id, { config })).rejects.toThrow();
    await updateItsmConnection(conn.id, { config, credentials: { signingSecret: "new" } });
    expect(decryptCredentials(String(connectionStore.get(conn.id)?.credentialsEnc))).toEqual({
      webhookUrl: config.webhookUrl, signingSecret: "new", ...(shared ? { webhookSecret: "new" } : {}),
    });
  });

  it("keeps the stored config when a PATCH does not mention it", async () => {
    // Regression: `itsmConfigSchema` carried `.default({})`, so a body that never
    // mentioned `config` still parsed to `{ config: {} }` — the update then wrote
    // that empty object over webhookUrl/chatId/headers. For an outbound
    // connection the readiness check turned it into a confusing 4xx instead;
    // for an inbound one the config was silently lost.
    const conn = await createItsmConnection({
      name: "Ops webhook",
      provider: "generic_webhook",
      direction: "bidirectional",
      credentials: { webhookSecret: "abc" },
      config: { webhookUrl: "https://hooks.example.com/x", createOnInbound: true },
    });

    const updated = await updateItsmConnection(conn.id, { enabled: false });

    expect(updated.enabled).toBe(false);
    expect(updated.config).toEqual({
      webhookConfigured: true,
      webhookHost: "hooks.example.com",
      createOnInbound: true,
    });
    expect(updated.config.webhookUrl).toBeUndefined();
  });

  it("preserves disabled inbound creation on a partial config update", async () => {
    const conn = await createItsmConnection({
      name: "Inbound only",
      provider: "slack",
      direction: "inbound",
      credentials: { webhookSecret: "secret" },
      config: { defaultCategory: "ops", createOnInbound: false },
    });

    const updated = await updateItsmConnection(conn.id, {
      config: { defaultCategory: "billing" },
    });

    expect(updated.config).toEqual({ defaultCategory: "billing", createOnInbound: false });
  });

  it("rejects a PATCH with no fields at all", async () => {
    const conn = await createItsmConnection({
      name: "Inbound only",
      provider: "slack",
      direction: "inbound",
      credentials: { webhookSecret: "secret" },
      config: {},
    });

    await expect(updateItsmConnection(conn.id, {})).rejects.toThrow();
  });

  it("propagates non-unique event persistence failures", async () => {
    forcedEventCreateError = Object.assign(new Error("foreign key unavailable"), {
      code: "P2003",
    });

    await expect(
      recordEvent({
        connectionId: "missing",
        teamId: null,
        direction: "inbound",
        eventType: "ticket.create",
        status: "error",
        externalId: "ext-failed",
      }),
    ).rejects.toThrow("foreign key unavailable");
  });

  it("handles signed inbound ticket create", async () => {
    const conn = await createItsmConnection(
      {
        name: "Inbound",
        provider: "generic_webhook",
        direction: "inbound",
        credentials: { webhookSecret: "sec" },
        config: { createOnInbound: true, defaultPriority: "HIGH" },
      },
      { userId: "user1", roles: ["admin"], currentTeamId: "team_ops" },
    );
    const rawBody = JSON.stringify({
      eventType: "ticket.create",
      externalId: "ext-99",
      ticket: { title: "From IM", description: "Please help" },
    });
    const sig = createHmac("sha256", "sec").update(rawBody).digest("hex");
    const result = await handleInboundWebhook({
      connectionId: conn.id,
      rawBody,
      signatureHeader: `sha256=${sig}`,
      json: JSON.parse(rawBody) as Record<string, unknown>,
      systemUserId: "sys",
    });
    expect(result.action).toBe("create");
    expect(result.ticketId).toMatch(/^tk_/);
    expect(result.event.status).toBe("ok");
  });

  it("takes no events for a deleted customer's connection", async () => {
    // They kept creating and changing the hidden customer's tickets.
    const conn = await createItsmConnection(
      { name: "Gone", provider: "generic_webhook", direction: "inbound", credentials: { webhookSecret: "sec" }, config: { createOnInbound: true } },
      { userId: "user1", roles: ["admin"], currentTeamId: "team_gone" },
    );
    deletedTeams.add("team_gone");
    const rawBody = JSON.stringify({ eventType: "ticket.create", externalId: "gone-1", ticket: { title: "x", description: "y" } });
    const signatureHeader = `sha256=${createHmac("sha256", "sec").update(rawBody).digest("hex")}`;
    await expect(handleInboundWebhook({ connectionId: conn.id, rawBody, signatureHeader, json: JSON.parse(rawBody) as Record<string, unknown>, systemUserId: "sys" }))
      .rejects.toMatchObject({ status: 404 });
    deletedTeams.delete("team_gone");
  });

  it("deduplicates an inbound externalId before repeating ticket side effects", async () => {
    const conn = await createItsmConnection({
      name: "Inbound idempotency",
      provider: "generic_webhook",
      direction: "inbound",
      credentials: { webhookSecret: "sec" },
      config: { createOnInbound: true },
    });
    const rawBody = JSON.stringify({
      eventType: "ticket.create",
      externalId: "event-stable-1",
      ticket: { title: "Create once", description: "Do not duplicate" },
    });
    const signatureHeader = `sha256=${createHmac("sha256", "sec").update(rawBody).digest("hex")}`;
    const request = {
      connectionId: conn.id,
      rawBody,
      signatureHeader,
      json: JSON.parse(rawBody) as Record<string, unknown>,
      systemUserId: "sys",
    };

    const first = await handleInboundWebhook(request);
    const second = await handleInboundWebhook(request);

    expect(second.ticketId).toBe(first.ticketId);
    expect(second.event.id).toBe(first.event.id);
    expect(Array.from(ticketStore.values()).filter((ticket) => ticket.title === "Create once")).toHaveLength(1);
  });

  it("processes a retried inbound event after its first attempt failed (no permanent dedupe of failures)", async () => {
    const conn = await createItsmConnection({
      name: "Inbound retry",
      provider: "generic_webhook",
      direction: "inbound",
      credentials: { webhookSecret: "sec" },
      config: { createOnInbound: true },
    });
    const rawBody = JSON.stringify({ eventType: "ticket.create", externalId: "event-retry-1", ticket: { title: "Retry me", description: "x" } });
    const request = {
      connectionId: conn.id,
      rawBody,
      signatureHeader: `sha256=${createHmac("sha256", "sec").update(rawBody).digest("hex")}`,
      json: JSON.parse(rawBody) as Record<string, unknown>,
      systemUserId: "sys",
    };
    failNextTicketCreate = true;
    await expect(handleInboundWebhook(request)).rejects.toThrow("temporarily unavailable");
    const retry = await handleInboundWebhook(request);
    expect(retry).toMatchObject({ action: "create", event: expect.objectContaining({ status: "ok" }) });
    expect(retry.ticketId).toMatch(/^tk_/);
    expect(Array.from(ticketStore.values()).filter((ticket) => ticket.title === "Retry me")).toHaveLength(1);
    // One event row for the external id, now finished.
    expect(Array.from(eventStore.values()).filter((event) => event.externalId === "event-retry-1")).toHaveLength(1);
  });

  it("does not repeat a side effect that succeeded when only its bookkeeping failed", async () => {
    const conn = await createItsmConnection({
      name: "Inbound bookkeeping",
      provider: "generic_webhook",
      direction: "inbound",
      credentials: { webhookSecret: "sec" },
      config: { createOnInbound: true },
    });
    const rawBody = JSON.stringify({ eventType: "ticket.create", externalId: "event-applied-1", ticket: { title: "Create exactly once", description: "x" } });
    const request = {
      connectionId: conn.id,
      rawBody,
      signatureHeader: `sha256=${createHmac("sha256", "sec").update(rawBody).digest("hex")}`,
      json: JSON.parse(rawBody) as Record<string, unknown>,
      systemUserId: "sys",
    };
    failNextConnectionAcknowledgment = true;
    await expect(handleInboundWebhook(request)).rejects.toThrow("event store unavailable");
    const retry = await handleInboundWebhook(request);
    expect(retry).toMatchObject({ action: "create", event: expect.objectContaining({ status: "ok" }) });
    expect(Array.from(ticketStore.values()).filter((ticket) => ticket.title === "Create exactly once")).toHaveLength(1);
    expect(retry.ticketId).toBe(Array.from(ticketStore.values()).find((ticket) => ticket.title === "Create exactly once")!.id);
  });

  it("rejects inbound with bad signature", async () => {
    const conn = await createItsmConnection(
      {
        name: "Inbound2",
        provider: "generic_webhook",
        direction: "inbound",
        credentials: { webhookSecret: "sec" },
        config: { createOnInbound: true },
      },
      { userId: "user1", roles: ["admin"], currentTeamId: "team_ops" },
    );
    await expect(
      handleInboundWebhook({
        connectionId: conn.id,
        rawBody: "{}",
        signatureHeader: "sha256=00",
        json: {},
        systemUserId: "sys",
      }),
    ).rejects.toThrow(/signature|Invalid/i);
  });

  it("records outbound test delivery", async () => {
    const conn = await createItsmConnection(
      {
        name: "Out",
        provider: "generic_webhook",
        direction: "outbound",
        config: { webhookUrl: "https://hooks.example.com/y" },
      },
      { userId: "user1", roles: ["admin"], currentTeamId: "team_ops" },
    );
    const result = await testItsmConnection(conn.id, "ping");
    expect(result.ok).toBe(true);
    expect(result.event.eventType).toBe("connection.test");
  });

  it("stamps inbound-created tickets with connection teamId", async () => {
    const conn = await createItsmConnection(
      {
        name: "Team inbound",
        provider: "generic_webhook",
        direction: "inbound",
        credentials: { webhookSecret: "sec" },
        config: { createOnInbound: true },
      },
      { userId: "user1", roles: ["admin"], currentTeamId: "team_ops" },
    );
    expect(conn.teamId).toBe("team_ops");
    const rawBody = JSON.stringify({
      eventType: "ticket.create",
      externalId: "team-create",
      ticket: { title: "Scoped", description: "from team conn" },
    });
    const sig = createHmac("sha256", "sec").update(rawBody).digest("hex");
    const result = await handleInboundWebhook({
      connectionId: conn.id,
      rawBody,
      signatureHeader: `sha256=${sig}`,
      json: JSON.parse(rawBody) as Record<string, unknown>,
      systemUserId: "sys",
    });
    expect(result.action).toBe("create");
    const ticket = ticketStore.get(result.ticketId!);
    expect(ticket?.teamId).toBe("team_ops");
  });

  it("rejects inbound comment on ticket outside connection team", async () => {
    const conn = await createItsmConnection(
      {
        name: "Team inbound comment",
        provider: "generic_webhook",
        direction: "inbound",
        credentials: { webhookSecret: "sec" },
        config: { createOnInbound: true },
      },
      { userId: "user1", roles: ["admin"], currentTeamId: "team_ops" },
    );
    // Foreign-team ticket planted in store
    ticketStore.set("tk_foreign", {
      id: "tk_foreign",
      title: "Other",
      status: "OPEN",
      teamId: "team_other",
    });
    const rawBody = JSON.stringify({
      eventType: "ticket.comment",
      externalId: "team-comment",
      ticketId: "tk_foreign",
      comment: { body: "cross-team poke" },
    });
    const sig = createHmac("sha256", "sec").update(rawBody).digest("hex");
    // Processing error is recorded on ItsmEvent + lastError, then rethrown so
    // the public route can map it to a non-2xx response (no HTTP false success).
    await expect(
      handleInboundWebhook({
        connectionId: conn.id,
        rawBody,
        signatureHeader: `sha256=${sig}`,
        json: JSON.parse(rawBody) as Record<string, unknown>,
        systemUserId: "sys",
      }),
    ).rejects.toThrow(/不存在|未找到|not found|customer/i);

    const ackForeignBody = JSON.stringify({
      eventType: "ticket.ping",
      externalId: "ack-foreign-1",
      ticketId: "tk_foreign",
    });
    const ackForeignSig = createHmac("sha256", "sec").update(ackForeignBody).digest("hex");
    await expect(
      handleInboundWebhook({
        connectionId: conn.id,
        rawBody: ackForeignBody,
        signatureHeader: `sha256=${ackForeignSig}`,
        json: JSON.parse(ackForeignBody) as Record<string, unknown>,
        systemUserId: "sys",
      }),
    ).rejects.toThrow(/不存在|未找到|not found|customer/i);

    ticketStore.set("tk_own", {
      id: "tk_own",
      title: "Own",
      status: "OPEN",
      teamId: "team_ops",
    });
    const ackOwnBody = JSON.stringify({
      eventType: "ticket.ping",
      externalId: "ack-own-1",
      ticketId: "tk_own",
    });
    const ackOwnSig = createHmac("sha256", "sec").update(ackOwnBody).digest("hex");
    const ackOwn = await handleInboundWebhook({
      connectionId: conn.id,
      rawBody: ackOwnBody,
      signatureHeader: `sha256=${ackOwnSig}`,
      json: JSON.parse(ackOwnBody) as Record<string, unknown>,
      systemUserId: "sys",
    });
    expect(ackOwn).toMatchObject({ action: "acknowledged", ticketId: "tk_own" });
  });

  async function combinedUpdateRequest(externalId?: string) {
    const conn = await createItsmConnection({
      name: "Inbound update", provider: "generic_webhook", direction: "inbound",
      credentials: { webhookSecret: "sec" }, config: {},
    });
    const ticketId = "tk_combined";
    ticketStore.set(ticketId, { id: ticketId, status: "OPEN", teamId: conn.teamId });
    const json = { externalId, ticketId, commentBody: "Investigating", status: "in progress" };
    const rawBody = JSON.stringify(json);
    return {
      connectionId: conn.id, json, rawBody, systemUserId: "sys",
      signatureHeader: `sha256=${createHmac("sha256", "sec").update(rawBody).digest("hex")}`,
    };
  }

  it("applies a comment and status change together and deduplicates them on retry", async () => {
    const request = await combinedUpdateRequest("combined-1");
    const { ticketId } = request.json;
    failNextConnectionAcknowledgment = true;
    await expect(handleInboundWebhook(request)).rejects.toThrow("event store unavailable");
    expect(await handleInboundWebhook(request)).toMatchObject({
      ticketId, action: "comment_status_update",
      event: { status: "ok", payload: { applied: true, action: "comment_status_update" } },
    });
    await handleInboundWebhook(request);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(addTicketComment).toHaveBeenCalledTimes(1);
    const tx = vi.mocked(addTicketComment).mock.calls[0]![0].db;
    expect(tx).toBeDefined();
    expect(tx).not.toBe(prisma);
    expect(addTicketComment).toHaveBeenCalledWith({
      ticketId, authorId: "sys", body: "[ITSM inbound] Investigating", skipItsmFanOut: true, db: tx,
    });
    expect(updateTicketStatus).toHaveBeenCalledExactlyOnceWith({
      id: ticketId, status: "IN_PROGRESS", outside: true, skipItsmFanOut: true, db: tx,
    });
    expect(tx?.itsmEvent.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: expect.any(String) },
      data: expect.objectContaining({ ticketId, status: "ok", payload: expect.objectContaining({ applied: true, action: "comment_status_update", sourceConnectionId: request.connectionId }) }),
    });
    expect(ticketStore.get(ticketId)?.status).toBe("IN_PROGRESS");
  });

  it("rejects unkeyed mutating generic callbacks before recording any side effect", async () => {
    const request = await combinedUpdateRequest();
    await expect(handleInboundWebhook(request)).rejects.toMatchObject({ status: 400 });
    expect(addTicketComment).not.toHaveBeenCalled();
    expect(updateTicketStatus).not.toHaveBeenCalled();
  });

  it("ignores non-admin body.teamId spoof on create", async () => {
    const created = await createItsmConnection(
      {
        name: "Spoof attempt",
        provider: "slack",
        direction: "outbound",
        config: { webhookUrl: "https://hooks.example.com/z" },
        teamId: "team_victim",
      },
      { userId: "u_op", roles: ["operator"], currentTeamId: "team_ops" },
    );
    // Non-admin must get session team, not body spoof
    expect(created.teamId).toBe("team_ops");
  });
});
