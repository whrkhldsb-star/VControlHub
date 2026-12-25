/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Signout must clear every cookie login can set. A leftover `csrf_token` on a
 * shared browser is a readable token belonging to the previous user, and a
 * leftover pending-2FA cookie still exchanges for a full session.
 */

const mocks = vi.hoisted(() => ({
  getApiSession: vi.fn(),
  auditUserAction: vi.fn(),
  publishSessionSignout: vi.fn(),
  revokeSessionToken: vi.fn(async (_token: string, _userId: string) => true),
  revokePending2faToken: vi.fn(async (_token: string) => true),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/logging", () => ({ createLogger: () => mocks.logger }));

vi.mock("@/lib/ws/session-signout", () => ({ publishSessionSignout: mocks.publishSessionSignout }));

vi.mock("@/lib/auth/api-session", () => ({
  getApiSession: mocks.getApiSession,
}));

vi.mock("@/lib/auth/audit-log", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/audit-log")>(), auditUserAction: mocks.auditUserAction }));

vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: async (
    _request: Request,
    _opts: unknown,
    handler: () => Promise<Response>,
  ) => handler(),
}));

vi.mock("@/lib/http/rate-limit-presets", () => ({
  GENERAL_WRITE_LIMIT: { key: "general-write" },
}));

vi.mock("@/lib/auth/session", () => ({
  getSessionCookieName: () => "vch_session",
  getPending2faCookieName: () => "vch_pending_2fa",
  revokeSessionToken: mocks.revokeSessionToken,
  revokePending2faToken: mocks.revokePending2faToken,
}));

vi.mock("@/lib/auth/csrf", () => ({
  getCsrfCookieName: () => "csrf_token",
}));

const route = await import("../route");

function clearedCookies(response: Response): Map<string, string> {
  const entries = new Map<string, string>();
  for (const header of response.headers.getSetCookie()) {
    const name = header.split("=")[0]!;
    entries.set(name, header);
  }
  return entries;
}

describe("POST /api/auth/signout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getApiSession.mockResolvedValue({
      userId: "u1",
      username: "alice",
      currentTeamId: "team_a",
    });
  });

  it("clears the session, CSRF and pending-2FA cookies", async () => {
    const response = await route.POST(
      new Request("https://hub.example/api/auth/signout", { method: "POST" }),
    );

    const cookies = clearedCookies(response);
    expect([...cookies.keys()].sort()).toEqual([
      "csrf_token",
      "vch_pending_2fa",
      "vch_session",
    ]);
    for (const header of cookies.values()) {
      // Max-Age=0 is what actually removes it; a bare empty value would leave
      // the cookie in place until its original expiry.
      expect(header).toContain("Max-Age=0");
      expect(header).toContain("Path=/");
    }
    // csrf_token is set readable at login, so the clear must match or the
    // browser keeps the original alongside a second HttpOnly one.
    expect(cookies.get("csrf_token")).not.toContain("HttpOnly");
    expect(cookies.get("vch_session")).toContain("HttpOnly");
    expect(cookies.get("vch_pending_2fa")).toContain("HttpOnly");
  });

  it("marks cookies Secure over HTTPS and redirects to /login", async () => {
    const response = await route.POST(
      new Request("https://hub.example/api/auth/signout", { method: "POST" }),
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/login");
    for (const header of clearedCookies(response).values()) {
      expect(header).toContain("Secure");
    }
  });

  it("confirms cookie clearing to the JSON client without a redirect", async () => {
    const response = await route.POST(new Request("https://hub.example/api/auth/signout", {
      method: "POST", headers: { Accept: "application/json" },
    }));
    expect(response.status).toBe(200);
    expect(response.headers.has("location")).toBe(false);
    expect(await response.json()).toEqual({ signedOut: true });
    expect(clearedCookies(response).size).toBe(3);
  });

  it("audits the signout before clearing, while the session is still resolvable", async () => {
    await route.POST(new Request("https://hub.example/api/auth/signout", { method: "POST" }));

    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u1",
      "auth.signout",
      expect.objectContaining({ username: "alice" }),
      undefined,
      "team_a",
    );
  });

  it("files a platform administrator's signout under no customer, like their sign-in", async () => {
    mocks.getApiSession.mockResolvedValue({ userId: "u_admin", username: "admin", roles: ["admin"], currentTeamId: "team_a" });
    await route.POST(new Request("https://hub.example/api/auth/signout", { method: "POST" }));
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u_admin", "auth.signout", expect.any(Object), undefined, null);
  });

  it("clears all cookies if the database cannot load the audit identity", async () => {
    mocks.getApiSession.mockRejectedValueOnce(new Error("unavailable"));
    const response = await route.POST(new Request("https://hub.example/api/auth/signout", { method: "POST" }));
    expect(response.status).toBe(303);
    expect([...clearedCookies(response).values()]).toHaveLength(3);
    for (const header of clearedCookies(response).values()) expect(header).toContain("Max-Age=0");
  });

  it("announces only this signed-out cookie, so its sockets and kept shells close and other devices stay", async () => {
    await route.POST(new Request("https://hub.example/api/auth/signout", {
      method: "POST", headers: { cookie: "other=1; vch_session=header.payload.sig; csrf_token=x" },
    }));
    expect(mocks.publishSessionSignout).toHaveBeenCalledTimes(1);
    expect(mocks.publishSessionSignout).toHaveBeenCalledWith("u1", "header.payload.sig");
  });

  it("announces nothing without a verified session, and still signs out when the announcement fails", async () => {
    mocks.getApiSession.mockResolvedValueOnce(null);
    await route.POST(new Request("https://hub.example/api/auth/signout", { method: "POST", headers: { cookie: "vch_session=forged.token" } }));
    expect(mocks.publishSessionSignout).not.toHaveBeenCalled();

    mocks.publishSessionSignout.mockImplementationOnce(() => { throw new Error("bus down"); });
    const response = await route.POST(new Request("https://hub.example/api/auth/signout", { method: "POST", headers: { cookie: "vch_session=a.b" } }));
    expect(response.status).toBe(303);
    expect(clearedCookies(response).size).toBe(3);
    expect(mocks.auditUserAction).toHaveBeenCalled();
  });

  it("durably revokes this cookie before announcing it, so a racing re-check already sees the revocation", async () => {
    await route.POST(new Request("https://hub.example/api/auth/signout", {
      method: "POST", headers: { cookie: "vch_session=header.payload.sig" },
    }));
    expect(mocks.revokeSessionToken).toHaveBeenCalledTimes(1);
    expect(mocks.revokeSessionToken).toHaveBeenCalledWith("header.payload.sig", "u1");
    expect(mocks.revokeSessionToken.mock.invocationCallOrder[0]!)
      .toBeLessThan(mocks.publishSessionSignout.mock.invocationCallOrder[0]!);
  });

  it("still tears down sockets, audits and clears cookies when the revocation cannot be persisted", async () => {
    mocks.revokeSessionToken.mockRejectedValueOnce(new Error("database unavailable"));
    const response = await route.POST(new Request("https://hub.example/api/auth/signout", {
      method: "POST", headers: { cookie: "vch_session=a.b" },
    }));
    expect(mocks.publishSessionSignout).toHaveBeenCalledWith("u1", "a.b");
    expect(mocks.auditUserAction).toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalledWith("signout revocation could not be persisted", expect.any(Error));
    expect(response.status).toBe(303);
    expect(clearedCookies(response).size).toBe(3);
    for (const header of clearedCookies(response).values()) expect(header).toContain("Max-Age=0");
  });

  it("revokes nothing without a verified session or a session cookie", async () => {
    mocks.getApiSession.mockResolvedValueOnce(null);
    await route.POST(new Request("https://hub.example/api/auth/signout", { method: "POST", headers: { cookie: "vch_session=forged.token" } }));
    await route.POST(new Request("https://hub.example/api/auth/signout", { method: "POST" }));
    expect(mocks.revokeSessionToken).not.toHaveBeenCalled();
  });

  it("still clears cookies when there is no resolvable session", async () => {
    mocks.getApiSession.mockResolvedValue(null);

    const response = await route.POST(
      new Request("https://hub.example/api/auth/signout", { method: "POST" }),
    );

    expect(mocks.auditUserAction).not.toHaveBeenCalled();
    expect(clearedCookies(response).size).toBe(3);
  });
});

it("admits only same-origin cancellation with a pending cookie and keeps full-session CSRF", async () => {
  const { NextRequest } = await import("next/server");
  const { proxy } = await import("@/proxy");
  const post = (cookie: string, origin?: string) => proxy(new NextRequest("https://hub.test/api/auth/signout", {
    method: "POST", headers: { cookie, ...(origin ? { origin } : {}) },
  }));
  const pending = "vch_pending_2fa=pending";
  expect((await post(pending, "https://hub.test")).headers.get("x-middleware-next")).toBe("1");
  expect((await post(pending, "https://other.test")).status).toBe(403);
  expect((await post(pending)).status).toBe(403);
  expect((await post(pending + "; vch_session=has-a-long.session-cookie", "https://hub.test")).status).toBe(403);
});
