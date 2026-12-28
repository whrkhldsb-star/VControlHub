import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    listApiTokenPage: vi.fn(),
    createApiToken: vi.fn(),
    revokeApiToken: vi.fn(),
    auditUserAction: vi.fn(),
  },
}));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: mocks.requireApiPermission,
}));
// Keep the real pure helpers (normalizeScopes / ALLOWED_API_TOKEN_SCOPES /
// isAllowedApiTokenScope) — the route now delegates scope validation to the
// service's normalizeScopes, so a wholesale stub would drift. Only the three
// DB-touching functions are mocked. `@/lib/db` is a lazy Proxy, so importing
// the real module here instantiates no Prisma client.
vi.mock("@/lib/api-token/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-token/service")>();
  return {
    ...actual,
    listApiTokenPage: mocks.listApiTokenPage,
    createApiToken: mocks.createApiToken,
    revokeApiToken: mocks.revokeApiToken,
  };
});
vi.mock("@/lib/auth/audit-log", () => ({
  accountSecurityAuditTeam: (s: { roles?: readonly string[]; currentTeamId?: string | null }) =>
    s.roles?.includes("admin") ? null : s.currentTeamId,
  auditUserAction: mocks.auditUserAction,
}));

const route = await import("../route");

const session = {
  userId: "u1",
  username: "alice",
  roles: ["admin"] as const,
  mustChangePassword: false,
  currentTeamId: "team_1",
};

describe("/api/api-tokens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
    mocks.listApiTokenPage.mockResolvedValue({ total: 1, nextCursor: null, tokens: [
      {
        id: "tok1",
        name: "cli",
        tokenPrefix: "whr_1234",
        tokenSuffix: "abcdef",
        scopes: ["read"],
        approvalMode: "high_risk",
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ] });
    mocks.createApiToken.mockImplementation(async (input) => ({
      token: "whr_plain_once",
      apiToken: {
        id: "tok1",
        name: input.name,
        tokenPrefix: "whr_plai",
        tokenSuffix: "n_once",
        scopes: input.scopes,
        approvalMode: input.approvalMode,
        expiresAt: input.expiresAt ?? null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    }));
    mocks.revokeApiToken.mockResolvedValue({
      id: "tok1",
      teamId: "token-owning-customer",
      tokenPrefix: "whr_plai",
      tokenSuffix: "n_once",
    });
  });

  it("lists safe token metadata without hashes or plaintext tokens", async () => {
    const res = await route.GET(new Request("http://local/api/api-tokens"));
    expect(res.status).toBe(200);
    expect(mocks.requireApiPermission).toHaveBeenCalledWith("api-token:manage");
    expect(mocks.listApiTokenPage).toHaveBeenCalledWith("u1", { pageSize: 200, status: "all" });
    const body = await res.json();
    expect(body.tokens).toHaveLength(1);
    expect(body.tokens[0].approvalMode).toBe("high_risk");
    expect(JSON.stringify(body)).not.toContain("tokenHash");
    expect(JSON.stringify(body)).not.toContain("whr_plain_once");
  });

  it.each([[], ["read", "server:read"]].map(scopes => ({ scopes })))("rejects ambiguous or empty grants $scopes", async ({ scopes }) => {
    const response = await route.POST(new Request("http://local/api/api-tokens", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "cli", scopes }),
    }));
    expect(response.status).toBe(400);
    expect(mocks.createApiToken).not.toHaveBeenCalled();
  });

  it("rejects unknown scopes before creating a token", async () => {
    const req = new Request("http://local/api/api-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "cli",
        scopes: ["read", "admin:everything"],
      }),
    });
    const res = await route.POST(req);
    expect(res.status).toBe(400);
    // The rejection names the offending scope; assert on that (locale-independent)
    // rather than the literal word "scope", since the message is i18n'd.
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining("admin:everything"),
    });
    expect(mocks.createApiToken).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON token creation with the shared bodySchema error envelope", async () => {
    const req = new Request("http://local/api/api-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });

    const res = await route.POST(req);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Request body is not valid JSON" });
    expect(mocks.createApiToken).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("creates a token, returns plaintext once, and writes audit metadata without the token", async () => {
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const req = new Request("http://local/api/api-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: " cli ",
        scopes: ["server:read", "health:read"],
        expiresAt,
      }),
    });
    const res = await route.POST(req);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.token).toBe("whr_plain_once");
    expect(body.apiToken).not.toHaveProperty("tokenHash");
    expect(mocks.createApiToken.mock.calls[0]![0].session).toBe(session);
    expect(mocks.createApiToken).toHaveBeenCalledWith({
      session,
      name: "cli",
      scopes: ["server:read", "health:read"],
      approvalMode: "high_risk",
      expiresAt: new Date(expiresAt),
    });
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u1",
      "api_token.create",
      expect.objectContaining({
        tokenId: "tok1",
        scopes: ["server:read", "health:read"],
        approvalMode: "high_risk",
      }),
    undefined, null);
    expect(JSON.stringify(mocks.auditUserAction.mock.calls)).not.toContain(
      "whr_plain_once",
    );
  });

  it.each(["always", "high_risk", "never"])("returns and audits the issued %s policy", async approvalMode => {
    const res = await route.POST(new Request("http://local/api/api-tokens", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "agent", scopes: ["command:create", "command:execute"], approvalMode }),
    }));
    expect(res.status).toBe(201);
    expect((await res.json()).apiToken.approvalMode).toBe(approvalMode);
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "api_token.create", expect.objectContaining({ approvalMode }), undefined, null);
  });

  it("rejects unknown approval modes without issuing a token", async () => {
    const res = await route.POST(new Request("http://local/api/api-tokens", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "agent", approvalMode: "sometimes" }),
    }));
    expect(res.status).toBe(400);
    expect(mocks.createApiToken).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it.each([["2031-02-30T00:00:00Z", 400], ["2031-02-29T00:00:00+0800", 400], ["2032-02-29T00:00:00+08:00", 201]])(
    "validates the calendar date before applying its timezone (%s)", async (expiresAt, status) => {
      const res = await route.POST(new Request("http://local/api/api-tokens", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "cli", expiresAt }),
      }));
      expect(res.status).toBe(status);
    },
  );

  it("rejects bare datetime-local expiresAt without timezone offset", async () => {
    const req = new Request("http://local/api/api-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "cli",
        scopes: ["read"],
        expiresAt: "2026-07-22T10:00",
      }),
    });
    const res = await route.POST(req);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.stringMatching(/timezone|ISO-8601/i),
    });
    expect(mocks.createApiToken).not.toHaveBeenCalled();
  });

  it("audits a revocation against the token's customer after the actor switches customers", async () => {
    const req = new Request("http://local/api/api-tokens?id=tok1", {
      method: "DELETE",
    });
    const res = await route.DELETE(req);
    expect(res.status).toBe(200);
    expect(mocks.revokeApiToken).toHaveBeenCalledWith({
      userId: "u1",
      id: "tok1",
    });
    expect((await res.json()).token.teamId).toBe("token-owning-customer");
    expect(mocks.auditUserAction).not.toHaveBeenCalled(); // The service commits the first audit with the revoke.
  });

  it("surfaces a 404 (not a 500) when revoking a nonexistent or non-owned token", async () => {
    const { NotFoundError } = await import("@/lib/errors");
    mocks.revokeApiToken.mockRejectedValueOnce(new NotFoundError("API token not found"));
    const req = new Request("http://local/api/api-tokens?id=ghost", {
      method: "DELETE",
    });
    const res = await route.DELETE(req);
    expect(res.status).toBe(404);
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });
});
