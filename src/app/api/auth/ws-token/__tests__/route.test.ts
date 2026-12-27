import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { withRateLimitMock, rateLimitResponseMock } = vi.hoisted(() => ({
  withRateLimitMock: vi.fn(() => ({ allowed: true, retryAfterMs: 0, remaining: 10 })),
  rateLimitResponseMock: vi.fn((retryAfterMs: number) => new Response(JSON.stringify({ error: "rate limited" }), {
    status: 429,
    headers: { "Retry-After": String(Math.ceil(retryAfterMs / 1000)) },
  })),
}));

vi.mock("@/lib/db", () => import("@/test/empty-settings-db"));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: vi.fn(),
}));

vi.mock("@/lib/auth/ssh-ws-token", () => ({
  createSshWsHandshakeToken: vi.fn(() => "short-lived-token"),
}));

vi.mock("@/lib/server/team-access", () => ({
  assertServerTeamAccess: vi.fn(async () => ({ ok: true as const })),
}));

vi.mock("@/lib/http/rate-limit-presets", () => ({
  GENERAL_WRITE_LIMIT: { maxRequests: 30, windowMs: 60_000 },
  WS_TOKEN_LIMIT: { maxRequests: 120, windowMs: 60_000 },
  withRateLimit: withRateLimitMock,
  rateLimitResponse: rateLimitResponseMock,
}));

import { requireApiPermission } from "@/lib/auth/require-api-permission";
import { createSshWsHandshakeToken } from "@/lib/auth/ssh-ws-token";
import { getSessionCookieName } from "@/lib/auth/session";
import { POST } from "../route";

/** The handshake is bound to the HttpOnly session cookie, never to request body. */
const SESSION_COOKIE = `${getSessionCookieName()}=session-token`;

describe("POST /api/auth/ws-token", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    withRateLimitMock.mockReturnValue({ allowed: true, retryAfterMs: 0, remaining: 10 });
    process.env.SSH_WS_SECRET = "unit-test-ssh-ws-key";
    vi.stubEnv("SSH_WS_ALLOWED_ORIGINS", "https://Console.Example.Test");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("returns guidance only for the authenticated unlisted public origin", async () => {
    vi.mocked(requireApiPermission).mockResolvedValueOnce({ session: { userId: "u", username: "a", roles: ["admin"], mustChangePassword: false, currentTeamId: null } });
    const res = await POST(new NextRequest("http://internal/api/auth/ws-token", { method: "POST", body: JSON.stringify({ serverId: "s" }),
      headers: { cookie: `${SESSION_COOKIE}; vps-locale=en`, origin: "https://public.test" } }));
    expect(res.status).toBe(403);
    const refusal = await res.json();
    expect(refusal).toMatchObject({ code: "FORBIDDEN", reason: "GATEWAY_ORIGIN_NOT_CONFIGURED", message: expect.stringContaining("SSH_WS_ALLOWED_ORIGINS") });
    expect(JSON.stringify(refusal)).not.toMatch(/console\.example/i);
    expect(createSshWsHandshakeToken).not.toHaveBeenCalled();
  });

  it("returns a short-lived token and never exposes SSH_WS_SECRET", async () => {
    vi.mocked(requireApiPermission).mockResolvedValue({
      session: {
        userId: "user-1",
        username: "alice",
        roles: ["admin"],
        mustChangePassword: false,
        currentTeamId: null,
      },
    });

    const response = await POST(
      new NextRequest("https://console.example.test/api/auth/ws-token", {
        method: "POST",
        body: JSON.stringify({ serverId: "server-1", sessionToken: "attacker-supplied" }),
        headers: {
          "content-type": "application/json",
          origin: "https://console.example.test",
          cookie: SESSION_COOKIE,
        },
      }),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ token: "short-lived-token", expiresIn: 60 });
    expect(JSON.stringify(body)).not.toContain("unit-test-ssh-ws-key");
    expect(createSshWsHandshakeToken).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        serverId: "server-1",
        origin: "https://console.example.test",
        sessionId: "session-token",
        secret: "unit-test-ssh-ws-key",
      }),
    );
  });

  it("requires a concrete serverId", async () => {
    vi.mocked(requireApiPermission).mockResolvedValue({
      session: {
        userId: "user-1",
        username: "alice",
        roles: ["admin"],
        mustChangePassword: false,
        currentTeamId: null,
      },
    });

    const response = await POST(
      new NextRequest("https://console.example.test/api/auth/ws-token", {
        method: "POST",
        body: JSON.stringify({ serverId: "" }),
        headers: {
          "content-type": "application/json",
          origin: "https://console.example.test",
          cookie: SESSION_COOKIE,
        },
      }),
    );

    expect(response.status).toBe(400);
    expect(createSshWsHandshakeToken).not.toHaveBeenCalled();
  });

  it("rate limits token minting before permission checks", async () => {
    withRateLimitMock.mockReturnValue({ allowed: false, retryAfterMs: 12_000, remaining: 0 });

    const response = await POST(
      new NextRequest("https://console.example.test/api/auth/ws-token", {
        method: "POST",
        body: JSON.stringify({ serverId: "server-1" }),
        headers: { "content-type": "application/json", cookie: SESSION_COOKIE },
      }),
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("12");
    expect(requireApiPermission).not.toHaveBeenCalled();
    expect(createSshWsHandshakeToken).not.toHaveBeenCalled();
  });

  it("denies handshake minting for servers outside the caller's team", async () => {
    const { assertServerTeamAccess } = await import("@/lib/server/team-access");
    vi.mocked(requireApiPermission).mockResolvedValue({
      session: {
        userId: "user-1",
        username: "alice",
        roles: ["operator"],
        mustChangePassword: false,
        currentTeamId: "team-a",
      },
    });
    vi.mocked(assertServerTeamAccess).mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "Server not found" }, { status: 404 }),
    });

    const response = await POST(
      new NextRequest("https://console.example.test/api/auth/ws-token", {
        method: "POST",
        body: JSON.stringify({ serverId: "other-team-server" }),
        headers: {
          "content-type": "application/json",
          origin: "https://console.example.test",
          cookie: SESSION_COOKIE,
        },
      }),
    );

    expect(response.status).toBe(404);
    expect(createSshWsHandshakeToken).not.toHaveBeenCalled();
  });

  it("refuses to mint when there is no session cookie, even if the body offers one", async () => {
    vi.mocked(requireApiPermission).mockResolvedValue({
      session: {
        userId: "user-1",
        username: "alice",
        roles: ["admin"],
        mustChangePassword: false,
        currentTeamId: null,
      },
    });

    const response = await POST(
      new NextRequest("https://console.example.test/api/auth/ws-token", {
        method: "POST",
        body: JSON.stringify({ serverId: "server-1", sessionToken: "attacker-supplied" }),
        headers: { "content-type": "application/json", origin: "https://console.example.test" },
      }),
    );

    expect(response.status).toBe(401);
    expect(createSshWsHandshakeToken).not.toHaveBeenCalled();
  });

  describe("SSH_WS_SECRET trimming", () => {
    const mint = () => POST(new NextRequest("https://console.example.test/api/auth/ws-token", {
      method: "POST",
      body: JSON.stringify({ serverId: "server-1" }),
      headers: { "content-type": "application/json", origin: "https://console.example.test", cookie: SESSION_COOKIE },
    }));
    beforeEach(() => {
      vi.mocked(requireApiPermission).mockResolvedValue({
        session: { userId: "user-1", username: "alice", roles: ["admin"], mustChangePassword: false, currentTeamId: null },
      });
    });

    it("signs with the trimmed secret the gateway verifies with", async () => {
      process.env.SSH_WS_SECRET = "  unit-test-ssh-ws-key\n";
      expect((await mint()).status).toBe(200);
      expect(createSshWsHandshakeToken).toHaveBeenCalledWith(expect.objectContaining({ secret: "unit-test-ssh-ws-key" }));
    });

    it("treats a blank secret as not configured", async () => {
      process.env.SSH_WS_SECRET = "  \t ";
      const response = await mint();
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "SSH_GATEWAY_NOT_CONFIGURED" });
      expect(createSshWsHandshakeToken).not.toHaveBeenCalled();
    });
  });
});
