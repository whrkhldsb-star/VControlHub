import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    testNotificationChannel: vi.fn(),
    withRateLimit: vi.fn(),
  },
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/settings/service", async (original) => ({
  NOTIFICATION_TEST_KEYS: (await original<typeof import("@/lib/settings/service")>()).NOTIFICATION_TEST_KEYS,
  testNotificationChannel: mocks.testNotificationChannel,
}));
vi.mock("@/lib/http/rate-limit-presets", async (original) => ({
  ...await original<typeof import("@/lib/http/rate-limit-presets")>(),
  withRateLimit: mocks.withRateLimit,
}));

const { POST } = await import("../route");

function post(body: unknown) {
  return new Request("http://localhost/api/settings/test-channel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/settings/test-channel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.withRateLimit.mockResolvedValue({ allowed: true });
    mocks.requireApiPermission.mockResolvedValue({ session: { userId: "u1", username: "alice", roles: ["admin"], currentTeamId: null } });
    mocks.testNotificationChannel.mockResolvedValue({ ok: true, channel: "smtp", delivered: ["ops@example.com"], failed: [] });
  });

  it("tests the channel with the page's values, passing on only that channel's fields", async () => {
    const response = await POST(post({
      channel: "smtp",
      values: { "smtp.host": "mail.example.com", "smtp.pass": "***", "smtp.alertRecipients": "ops@example.com", "telegram.botToken": "123:abc", "platform.name": "x" },
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, delivered: ["ops@example.com"] });
    expect(mocks.requireApiPermission).toHaveBeenCalledWith("user:manage");
    expect(mocks.testNotificationChannel).toHaveBeenCalledWith(
      "smtp",
      { "smtp.host": "mail.example.com", "smtp.pass": "***", "smtp.alertRecipients": "ops@example.com" },
      { username: "alice" },
    );
    // A handful of real messages a minute, not a mail cannon.
    expect(mocks.withRateLimit).toHaveBeenCalledWith(expect.any(Request), { maxRequests: 6, windowMs: 60_000 });
  });

  it("sends nothing without the permission, over the limit, or for an unknown channel or field", async () => {
    mocks.requireApiPermission.mockResolvedValueOnce(Response.json({ error: "forbidden" }, { status: 403 }));
    expect((await POST(post({ channel: "telegram", values: {} }))).status).toBe(403);

    mocks.withRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterMs: 30_000 });
    expect((await POST(post({ channel: "telegram", values: {} }))).status).toBe(429);

    expect((await POST(post({ channel: "webhook", values: {} }))).status).toBe(400);
    expect((await POST(post({ channel: "smtp", values: {}, extra: true }))).status).toBe(400);
    expect((await POST(post({ channel: "smtp", values: { "smtp.host": "x".repeat(4097) } }))).status).toBe(400);
    expect(mocks.testNotificationChannel).not.toHaveBeenCalled();
  });
});
