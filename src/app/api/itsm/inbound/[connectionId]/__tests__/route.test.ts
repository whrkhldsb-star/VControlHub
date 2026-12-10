/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The only endpoint in the app reachable without a session, so its guards are
 * the ones that matter most: shared-store rate limiting (per connection AND per
 * IP), a body cap applied before parse, and signature verification before any
 * side effect.
 */

const mocks = vi.hoisted(() => ({
  checkRateLimitAsync: vi.fn(),
  handleInboundWebhook: vi.fn(),
  roleFindFirst: vi.fn(),
  userFindFirst: vi.fn(),
}));

// Keep the real `getClientIp` — the IP bucket is the whole point of the
// per-IP limit below, and it is now proxy-aware (reads N hops from the right).
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  checkRateLimitAsync: mocks.checkRateLimitAsync,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    role: { findFirst: mocks.roleFindFirst },
    user: { findFirst: mocks.userFindFirst },
  },
}));
vi.mock("@/lib/itsm/service", () => ({
  handleInboundWebhook: mocks.handleInboundWebhook,
}));
vi.mock("@/lib/logging", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { POST } = await import("../route");

const CONTEXT = { params: Promise.resolve({ connectionId: "conn_1" }) };

function inbound(body: string, headers: Record<string, string> = {}) {
  return new Request("https://hub.example/api/itsm/inbound/conn_1", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

function allowed() {
  return { allowed: true, retryAfterMs: 0, remaining: 29 };
}

describe("POST /api/itsm/inbound/[connectionId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkRateLimitAsync.mockResolvedValue(allowed());
    mocks.roleFindFirst.mockResolvedValue({ id: "role_admin" });
    mocks.userFindFirst.mockResolvedValue({ id: "u_admin" });
    mocks.handleInboundWebhook.mockResolvedValue({
      event: { id: "evt_1", status: "ok" },
      ticketId: "tkt_1",
      action: "create",
    });
  });

  it("limits per source IP before the signature is known, and the connection's own budget only after it", async () => {
    // The service calls onVerified once the signature has passed.
    mocks.handleInboundWebhook.mockImplementationOnce(async (input: { onVerified?: () => Promise<void> }) => {
      await input.onVerified?.();
      return { event: { id: "evt_1", status: "ok" }, ticketId: "tkt_1", action: "create" };
    });
    await POST(inbound(JSON.stringify({ title: "disk full" }), { "x-forwarded-for": "203.0.113.9" }), CONTEXT);

    const calls = mocks.checkRateLimitAsync.mock.calls.map((call) => [call[0] as string, (call[1] as { maxRequests: number }).maxRequests]);
    const budget = (key: string) => calls.find(([name]) => name === key)?.[1];
    // Anonymous traffic spends its own address's budget and a wide ceiling per connection.
    expect(calls.slice(0, 2).map(([key]) => key).sort()).toEqual(["itsm-inbound:ip:203.0.113.9", "itsm-inbound:preauth:conn_1"]);
    expect(budget("itsm-inbound:ip:203.0.113.9")).toBe(30);
    expect(budget("itsm-inbound:preauth:conn_1")).toBe(600);
    // The connection's real budget is charged last, by the verified sender only.
    expect(calls[2]).toEqual(["itsm-inbound:conn:conn_1", 30]);
  });

  it("does not charge the connection's budget for a request whose signature never verified", async () => {
    // Anyone holding the (public) inbound address could otherwise spend the real sender's budget.
    const { ForbiddenError } = await import("@/lib/errors");
    mocks.handleInboundWebhook.mockRejectedValueOnce(new ForbiddenError("bad signature"));
    const res = await POST(inbound(JSON.stringify({ title: "forged" }), { "x-forwarded-for": "198.51.100.7" }), CONTEXT);

    expect(res.status).toBe(403);
    const keys = mocks.checkRateLimitAsync.mock.calls.map((call) => call[0] as string);
    expect(keys).not.toContain("itsm-inbound:conn:conn_1");
  });

  it("answers 429 with Retry-After when the verified sender exceeds the connection's budget", async () => {
    mocks.checkRateLimitAsync
      .mockResolvedValueOnce(allowed())
      .mockResolvedValueOnce(allowed())
      .mockResolvedValueOnce({ allowed: false, retryAfterMs: 9_100, remaining: 0 });
    mocks.handleInboundWebhook.mockImplementationOnce(async (input: { onVerified?: () => Promise<void> }) => {
      await input.onVerified?.();
      return { event: { id: "evt_1", status: "ok" }, ticketId: "tkt_1", action: "create" };
    });
    const res = await POST(inbound(JSON.stringify({ title: "disk full" })), CONTEXT);

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("10");
  });

  it("returns 429 with Retry-After when either limit is exhausted", async () => {
    mocks.checkRateLimitAsync
      .mockResolvedValueOnce(allowed())
      .mockResolvedValueOnce({ allowed: false, retryAfterMs: 4_200, remaining: 0 });

    const response = await POST(inbound(JSON.stringify({ title: "x" })), CONTEXT);

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(mocks.handleInboundWebhook).not.toHaveBeenCalled();
  });

  it("rejects an oversized declared body before reading it", async () => {
    const response = await POST(
      inbound(JSON.stringify({ title: "x" }), { "content-length": String(2 * 1024 * 1024) }),
      CONTEXT,
    );

    expect(response.status).toBe(413);
    expect(mocks.handleInboundWebhook).not.toHaveBeenCalled();
  });

  it("rejects an oversized actual body even when content-length lies", async () => {
    // A chunked or misdeclared request must still be capped after the read.
    const response = await POST(
      inbound(JSON.stringify({ pad: "x".repeat(1024 * 1024 + 64) })),
      CONTEXT,
    );

    expect(response.status).toBe(413);
    expect(mocks.handleInboundWebhook).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON without invoking the handler", async () => {
    const response = await POST(inbound("{not json"), CONTEXT);

    expect(response.status).toBe(400);
    expect(mocks.handleInboundWebhook).not.toHaveBeenCalled();
  });

  it.each(["null", "[]", "[{\"title\":\"x\"}]", "42", "\"text\""])("refuses %s, valid JSON but not an event object, without invoking the handler", async (body) => {
    // The field mapping read properties of it and failed with a 500.
    const response = await POST(inbound(body), CONTEXT);

    expect(response.status).toBe(400);
    expect(mocks.handleInboundWebhook).not.toHaveBeenCalled();
  });

  it("forwards the raw body and signature header so HMAC covers the exact bytes", async () => {
    const raw = JSON.stringify({ title: "disk full", external_id: "EXT-1" });
    await POST(inbound(raw, { "x-hub-signature-256": "sha256=abc" }), CONTEXT);

    expect(mocks.handleInboundWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn_1",
        // Re-serializing the parsed JSON would change the bytes and break HMAC.
        rawBody: raw,
        signatureHeader: "sha256=abc",
        headers: expect.any(Headers),
        resolveSystemUserId: expect.any(Function),
      }),
    );
    // Resolved by the service after verification (A8-08), not before.
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
    const call = mocks.handleInboundWebhook.mock.calls[0]![0] as { resolveSystemUserId: (teamId: string | null) => Promise<string | null> };
    await expect(call.resolveSystemUserId(null)).resolves.toBe("u_admin");
  });

  it("attributes customer-scoped inbound webhooks to a member of that customer team, never the platform admin", async () => {
    mocks.userFindFirst.mockResolvedValueOnce({ id: "u_customer_1" });
    await POST(inbound(JSON.stringify({ title: "disk full" })), CONTEXT);

    const call = mocks.handleInboundWebhook.mock.calls[0]![0] as { resolveSystemUserId: (teamId: string | null) => Promise<string | null> };
    await expect(call.resolveSystemUserId("team_cust_a")).resolves.toBe("u_customer_1");
    expect(mocks.roleFindFirst).not.toHaveBeenCalled();
    expect(mocks.userFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "ACTIVE", teamMembership: { is: { teamId: "team_cust_a" } } },
    }));
  });

  it("maps a rejected signature to its typed status instead of 200", async () => {
    const { ForbiddenError } = await import("@/lib/errors");
    mocks.handleInboundWebhook.mockRejectedValue(new ForbiddenError("Invalid webhook signature"));

    const response = await POST(inbound(JSON.stringify({ title: "x" })), CONTEXT);

    expect(response.status).toBe(403);
  });

  it("resolves no system user when no account exists; the service answers 503 instead of attributing tickets to nobody", async () => {
    mocks.roleFindFirst.mockResolvedValue(null);
    mocks.userFindFirst.mockResolvedValue(null);

    await POST(inbound(JSON.stringify({ title: "x" })), CONTEXT);

    const call = mocks.handleInboundWebhook.mock.calls[0]![0] as { resolveSystemUserId: (teamId: string | null) => Promise<string | null> };
    await expect(call.resolveSystemUserId(null)).resolves.toBeNull();
  });
});
