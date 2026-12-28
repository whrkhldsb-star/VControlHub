import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const {
  requireApiPermissionMock,
  requireApiSessionMock,
  withRateLimitMock,
  hasBearerAuthorizationMock,
  authenticateBearerForPermissionsMock,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  requireApiSessionMock: vi.fn(),
  withRateLimitMock: vi.fn(),
  hasBearerAuthorizationMock: vi.fn(),
  authenticateBearerForPermissionsMock: vi.fn(),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: requireApiPermissionMock }));
vi.mock("@/lib/auth/api-session", () => ({ requireApiSession: requireApiSessionMock, isSessionPayload: (value: unknown) => !!value && !(value instanceof Response) }));
vi.mock("@/lib/auth/bearer-token", () => ({
  hasBearerAuthorization: hasBearerAuthorizationMock,
  authenticateBearerForPermissions: authenticateBearerForPermissionsMock,
}));
vi.mock("@/lib/http/rate-limit-presets", async () => {
  const actual = await vi.importActual<typeof import("@/lib/http/rate-limit-presets")>("@/lib/http/rate-limit-presets");
  return { ...actual, withRateLimit: withRateLimitMock };
});

const { withApiRoute } = await import("../api-guard");

const session = { userId: "u1", username: "admin", roles: ["admin"] };

function request() {
  return new Request("https://example.test/api/demo");
}

async function json(response: Response) {
  return response.json() as Promise<Record<string, unknown>>;
}

describe("api guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session });
    requireApiSessionMock.mockResolvedValue(session);
    withRateLimitMock.mockResolvedValue({ allowed: true, retryAfterMs: 0, remaining: 1 });
    hasBearerAuthorizationMock.mockReturnValue(false);
  });

  it("passes the authorized session into the route handler", async () => {
    const response = await withApiRoute(request(), { permission: "snippet:manage" }, async ({ session }) => {
      return Response.json({ userId: session?.userId });
    });

    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ userId: "u1" });
    expect(requireApiPermissionMock).toHaveBeenCalledWith("snippet:manage");
  });

  it("returns permission responses before invoking the route handler", async () => {
    requireApiPermissionMock.mockResolvedValueOnce(Response.json({ error: "缺少权限" }, { status: 403 }));
    const handler = vi.fn(async () => Response.json({ ok: true }));

    const response = await withApiRoute(request(), { permission: "snippet:manage" }, handler);

    expect(response.status).toBe(403);
    expect(await json(response)).toEqual({ error: "缺少权限" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("accepts a bearer token for declarative permission routes", async () => {
    const tokenSession = { ...session, roles: [], permissions: ["server:read"] };
    hasBearerAuthorizationMock.mockReturnValue(true);
    authenticateBearerForPermissionsMock.mockResolvedValue({
      session: tokenSession,
      scopes: ["server:read"],
      tokenId: "token-1",
    });

    const response = await withApiRoute(request(), { permission: "server:read" }, async ({ session }) =>
      Response.json({ userId: session?.userId }),
    );

    expect(response.status).toBe(200);
    expect(authenticateBearerForPermissionsMock).toHaveBeenCalledWith(expect.any(Request), ["server:read"]);
    expect(requireApiPermissionMock).not.toHaveBeenCalled();
  });

  it("does not fall back to cookie auth when an explicit bearer token is rejected", async () => {
    hasBearerAuthorizationMock.mockReturnValue(true);
    authenticateBearerForPermissionsMock.mockResolvedValue(
      Response.json({ error: "invalid token" }, { status: 403 }),
    );
    const handler = vi.fn(async () => Response.json({ ok: true }));

    const response = await withApiRoute(request(), { permissions: ["server:read", "storage:read"] }, handler);

    expect(response.status).toBe(403);
    expect(requireApiSessionMock).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("checks an explicit token permission on a self-scoped route while admitting normal sessions", async () => {
    const options = { requireAuth: true as const, tokenPermissions: ["notification:manage" as const] };
    const handler = vi.fn(async () => Response.json({ ok: true }));
    expect((await withApiRoute(request(), options, handler)).status).toBe(200);
    expect(requireApiSessionMock).toHaveBeenCalledTimes(1);
    hasBearerAuthorizationMock.mockReturnValue(true);
    authenticateBearerForPermissionsMock.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    expect((await withApiRoute(request(), options, handler)).status).toBe(403);
    expect(authenticateBearerForPermissionsMock).toHaveBeenCalledWith(expect.any(Request), ["notification:manage"]);
    expect(requireApiSessionMock).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("applies rate limiting before auth", async () => {
    withRateLimitMock.mockResolvedValueOnce({ allowed: false, retryAfterMs: 2500, remaining: 0 });
    const handler = vi.fn(async () => Response.json({ ok: true }));

    const response = await withApiRoute(request(), { permission: "snippet:manage", rateLimit: { maxRequests: 1, windowMs: 1000 } }, handler);

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("3");
    expect(requireApiPermissionMock).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("can require auth without requiring a specific permission", async () => {
    const response = await withApiRoute(request(), { requireAuth: true }, async ({ session }) => {
      return Response.json({ userId: session?.userId });
    });

    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ userId: "u1" });
    expect(requireApiSessionMock).toHaveBeenCalledTimes(1);
  });

  it.each(["valid", "invalid"])("explains cookie-only controls without inspecting a %s bearer", async bearer => {
    hasBearerAuthorizationMock.mockReturnValue(true);
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const response = await withApiRoute(new Request(request(), { headers: { authorization: `Bearer ${bearer}` } }), { requireAuth: true }, handler);
    expect(response.status).toBe(403);
    expect(await json(response)).toMatchObject({ code: "FORBIDDEN", message: expect.stringMatching(/browser session/i) });
    expect(authenticateBearerForPermissionsMock).not.toHaveBeenCalled();
    expect(requireApiSessionMock).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("retains the unauthorized invalid-token message on eligible routes", async () => {
    hasBearerAuthorizationMock.mockReturnValue(true);
    authenticateBearerForPermissionsMock.mockResolvedValueOnce(null);
    const res = await withApiRoute(request(), { permission: "server:read" }, vi.fn());
    expect(res.status).toBe(401);
    expect(await json(res)).toMatchObject({ code: "AUTH_REQUIRED", message: expect.stringMatching(/invalid.*token/i) });
  });

  it("gives the same wire refusal for single and any-of permission guards", async () => {
    const { requireApiPermission } = await vi.importActual<typeof import("@/lib/auth/require-api-permission")>("@/lib/auth/require-api-permission");
    requireApiPermissionMock.mockImplementationOnce(requireApiPermission).mockImplementationOnce(requireApiPermission);
    requireApiSessionMock.mockResolvedValue({ ...session, roles: [], permissions: [] });
    const single = await withApiRoute(request(), { permission: "server:write" }, vi.fn());
    const any = await withApiRoute(request(), { permissions: ["server:write"] }, vi.fn());
    for (const res of [single, any]) { expect(res.status).toBe(403); expect(res.headers.get("x-request-id")).toBeTruthy(); }
    const body = await json(single);
    expect(body).toEqual({ code: "FORBIDDEN", error: "Insufficient permissions", message: "Insufficient permissions" });
    expect(await json(any)).toEqual(body);
  });

  it.each([["team:a", "b", 409], ["team:a", null, 409], ["all", "b", 409], ["all", null, 200], [null, "b", 200],
    ["team:a", "a", 200], ["team:__ALL__", null, 409], ["team:__ALL__", "__ALL__", 200], ["all", "__ALL__", 409],
    ["team:a%2Fb%20%25%E8%B5%B5", "a/b %赵", 200], ["team:%zz", null, 409], ["__ALL__", null, 409], ["", null, 409]] as const)(
    "compares draft %s to verified %s before parsing the body", async (expected, verified, status) => {
      requireApiSessionMock.mockResolvedValueOnce({ ...session, currentTeamId: verified });
      const handler = vi.fn(async () => Response.json({}));
      const req = new Request(request(), { method: "POST", headers: expected !== null ? { "x-vch-expected-team": expected } : {}, body: status === 409 ? "bad json" : "{}" });
      const res = await withApiRoute(req, { requireAuth: true, enforceExpectedTeam: true, bodySchema: z.object({}) }, handler);
      expect(res.status).toBe(status);
      if (status === 409) { expect(await json(res)).toMatchObject({ code: "CONFLICT" }); expect(handler).not.toHaveBeenCalled(); }
      else expect(handler).toHaveBeenCalledWith(expect.objectContaining({ session: expect.objectContaining({ currentTeamId: verified }) }));
    });

  it.each([["u2", "all", 401], ["u1", "team:other", 409], ["u1", "all", 200]] as const)(
    "rechecks draft owner %s and customer %s on the write itself", async (user, team, status) => {
      const handler = vi.fn(async () => Response.json({}));
      const req = new Request(request(), { method: "POST", headers: { "x-vch-expected-user": user, "x-vch-expected-team": team } });
      expect((await withApiRoute(req, { permission: "announcement:manage" }, handler)).status).toBe(status);
      expect(handler).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    });

  it("returns api-session 401 responses for auth-only routes", async () => {
    requireApiSessionMock.mockResolvedValueOnce(Response.json({ error: "未登录或会话已过期" }, { status: 401 }));
    const handler = vi.fn(async () => Response.json({ ok: true }));

    const response = await withApiRoute(request(), { requireAuth: true }, handler);

    expect(response.status).toBe(401);
    expect(await json(response)).toEqual({ error: "未登录或会话已过期" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("converts thrown errors to json responses without leaking raw message", async () => {
    const response = await withApiRoute(request(), {}, async () => {
      throw new Error("boom");
    });

    expect(response.status).toBe(500);
    // Error envelope is now {error, message, code}; 5xx must not
    // echo raw exception text to clients.
    expect(await json(response)).toMatchObject({
      code: "INTERNAL_ERROR",
      message: "Operation failed",
      error: "Operation failed",
    });
  });

  it("treats a request the browser cancelled as a client disconnect, not a server error", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const controller = new AbortController();
      const aborted = new Request("https://example.test/api/demo", { signal: controller.signal });
      const response = await withApiRoute(aborted, { permission: "snippet:manage" }, async () => {
        controller.abort();
        throw Object.assign(new Error("SSH command cancelled"), { name: "AbortError" });
      });
      expect(response.status).toBe(499);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("supports route-specific error mapping", async () => {
    const response = await withApiRoute(
      request(),
      {
        onError(error) {
          const message = error instanceof Error ? error.message : "failed";
          return Response.json({ error: message, custom: true }, { status: message.includes("端口") ? 409 : 500 });
        },
      },
      async () => {
        throw new Error("端口 8080 已被占用");
      },
    );

    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "端口 8080 已被占用", custom: true });
  });

  it("rejects a body or query holding U+0000 with a 400 instead of failing later in the database", async () => {
    const { z } = await import("zod");
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const bodyResponse = await withApiRoute(
      new Request("https://example.test/api/demo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "a\u0000b" }) }),
      { bodySchema: z.object({ name: z.string() }) },
      handler,
    );
    expect(bodyResponse.status).toBe(400);
    const queryResponse = await withApiRoute(
      new Request("https://example.test/api/demo?name=a%00b"),
      { querySchema: z.object({ name: z.string() }) },
      handler,
    );
    expect(queryResponse.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });

  it("TR-037: rejects POST body that fails the bodySchema with a 400 ValidationError envelope", async () => {
    const { z } = await import("zod");
    const bodySchema = z.object({ name: z.string().min(1), count: z.number().int().positive() });

    const handler = vi.fn(async () => Response.json({ ok: true }));
    const response = await withApiRoute(
      new Request("https://example.test/api/demo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "", count: -3 }),
      }),
      { bodySchema },
      handler,
    );

    expect(response.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
    const payload = await json(response);
    expect(payload).toMatchObject({ code: "VALIDATION_FAILED" });
    expect(payload.message).toEqual(expect.any(String));
    expect(payload.error).toEqual(expect.any(String));
  });

  it("TR-037: forwards the parsed body to the handler when bodySchema accepts the input", async () => {
    const { z } = await import("zod");
    const bodySchema = z.object({ name: z.string(), count: z.number() });

    const handler = vi.fn(async (ctx: { body: { name: string; count: number } }) =>
      Response.json({ greeting: `hi ${ctx.body.name}`, doubled: ctx.body.count * 2 }),
    );

    const response = await withApiRoute(
      new Request("https://example.test/api/demo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "world", count: 7 }),
      }),
      { bodySchema },

      handler as any,
    );

    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ greeting: "hi world", doubled: 14 });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("TR-037: rejects malformed JSON body with a clear ValidationError instead of crashing", async () => {
    const { z } = await import("zod");
    const response = await withApiRoute(
      new Request("https://example.test/api/demo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      }),
      { bodySchema: z.object({ a: z.string() }) },
      async () => Response.json({ ok: true }),
    );

    expect(response.status).toBe(400);
    const payload = await json(response);
    expect(payload).toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("rejects oversized JSON body via Content-Length before parse", async () => {
    const { z } = await import("zod");
    const response = await withApiRoute(
      new Request("https://example.test/api/demo", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(2 * 1024 * 1024),
        },
        body: JSON.stringify({ a: "x" }),
      }),
      { bodySchema: z.object({ a: z.string() }), maxBodyBytes: 1024 },
      async () => Response.json({ ok: true }),
    );

    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringMatching(/too large/i),
    });
  });

  it("rejects oversized streamed JSON without Content-Length", async () => {
    const { z } = await import("zod");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('{"a":"'));
        controller.enqueue(Buffer.from("x".repeat(2048)));
        controller.enqueue(Buffer.from('"}'));
        controller.close();
      },
    });
    const request = new Request("https://example.test/api/demo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const response = await withApiRoute(
      request,
      { bodySchema: z.object({ a: z.string() }), maxBodyBytes: 1024 },
      async () => Response.json({ ok: true }),
    );

    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.stringMatching(/too large/i),
    });
  });

  it("TR-037: querySchema parses URL query and rejects on type mismatch", async () => {
    const { z } = await import("zod");
    const querySchema = z.object({
      page: z.string().regex(/^\d+$/).transform((v) => Number(v)),
      sort: z.enum(["asc", "desc"]).optional(),
    });

    // Happy path
    const goodHandler = vi.fn(async (ctx: { query: { page: number; sort?: "asc" | "desc" } }) =>
      Response.json({ page: ctx.query.page, sort: ctx.query.sort ?? null }),
    );
    const ok = await withApiRoute(
      new Request("https://example.test/api/demo?page=3&sort=desc"),
      { querySchema },

      goodHandler as any,
    );
    expect(ok.status).toBe(200);
    expect(await json(ok)).toEqual({ page: 3, sort: "desc" });

    // Bad query
    const bad = await withApiRoute(
      new Request("https://example.test/api/demo?page=abc"),
      { querySchema },
      async () => Response.json({ ok: true }),
    );
    expect(bad.status).toBe(400);
    expect(await json(bad)).toMatchObject({ code: "VALIDATION_FAILED" });
  });
});
