/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError } from "@/lib/errors";

/**
 * Session cookies are bound to the password they were minted against, so a
 * password change invalidates every session of that account. That is the point
 * for the *other* sessions, but the user who just typed their own new password
 * must not be bounced to /login by their own action — this action has to mint a
 * replacement cookie against the new credential.
 */

const mocks = vi.hoisted(() => ({
  getApiSession: vi.fn(),
  withRateLimit: vi.fn(),
  changePassword: vi.fn(),
  precheckPasswordChange: vi.fn(),
  reservePasswordChangeAttempt: vi.fn(),
  settleAttempt: vi.fn(),
  createSessionToken: vi.fn(),
  getConfiguredSessionTtlSeconds: vi.fn(),
  cookieSet: vi.fn(),
  cookieGet: vi.fn(),
  sessionTokenExpiresAt: vi.fn(),
  headerGet: vi.fn(),
  revalidatePath: vi.fn(),
  verifiedSessionSignIn: vi.fn(() => ({ sid: "this-sign-in-sid-00001", signedInAt: 0 })),
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: mocks.cookieSet, get: mocks.cookieGet }),
  headers: async () => ({ get: mocks.headerGet }),
}));
vi.mock("@/lib/auth/api-session", () => ({ getApiSession: mocks.getApiSession }));
vi.mock("@/lib/auth/service", () => ({
  changePassword: mocks.changePassword,
  precheckPasswordChange: mocks.precheckPasswordChange,
  reservePasswordChangeAttempt: mocks.reservePasswordChangeAttempt,
}));
vi.mock("@/lib/auth/session", () => ({
  createSessionToken: mocks.createSessionToken,
  getConfiguredSessionTtlSeconds: mocks.getConfiguredSessionTtlSeconds,
  getSessionCookieName: () => "vch_session",
  sessionTokenExpiresAt: mocks.sessionTokenExpiresAt,
  verifiedSessionSignIn: mocks.verifiedSessionSignIn,
}));
vi.mock("@/lib/i18n/translations", () => ({
  getServerLocale: async () => "en",
  t: (key: string) => key,
}));
vi.mock("@/lib/config/env", () => ({
  config: { app: { baseUrl: "https://hub.example" }, auth: { sessionCookieName: "vch_session" } },
}));

vi.mock("@/lib/http/rate-limit-presets", async (original) => ({
  ...await original<typeof import("@/lib/http/rate-limit-presets")>(),
  withRateLimit: mocks.withRateLimit,
}));

const { POST } = await import("../route");

function change(input: object, headers = {}) {
  return POST(new Request("http://hub.example/api/account/password", {
    method: "POST", body: JSON.stringify(input),
    headers: { "x-forwarded-proto": mocks.headerGet(), cookie: "csrf_token=token", "x-csrf-token": "token", ...headers },
  }));
}

async function submit() {
  return (await change(GOOD_INPUT)).json();
}

const GOOD_INPUT = {
  currentPassword: "old-pw",
  newPassword: "new-pw",
  confirmPassword: "new-pw",
};

describe("POST /api/account/password", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.withRateLimit.mockResolvedValue({ allowed: true });
    mocks.getApiSession.mockResolvedValue({
      userId: "u1",
      username: "alice",
      roles: ["operator"],
      mustChangePassword: true,
      currentTeamId: "team_a",
    });
    mocks.changePassword.mockResolvedValue({ success: true, credentialBinding: { fingerprint: "new-password-proof", epoch: 2 } });
    mocks.createSessionToken.mockResolvedValue("fresh.token");
    mocks.getConfiguredSessionTtlSeconds.mockResolvedValue(604_800);
    mocks.cookieGet.mockReturnValue({ value: "old.cookie" });
    mocks.sessionTokenExpiresAt.mockReturnValue(null);
    mocks.precheckPasswordChange.mockResolvedValue(null);
    mocks.settleAttempt.mockResolvedValue(undefined);
    mocks.reservePasswordChangeAttempt.mockResolvedValue({ settle: mocks.settleAttempt });
    mocks.headerGet.mockReturnValue("https");
  });

  it("requires a browser session and valid JSON fields before checking the password", async () => {
    mocks.getApiSession.mockResolvedValueOnce(null);
    expect((await change(GOOD_INPUT)).status).toBe(401);
    expect((await change(GOOD_INPUT, { authorization: "Bearer token" })).status).toBe(403);
    expect(mocks.getApiSession).toHaveBeenCalledOnce();
    expect((await change(GOOD_INPUT, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect((await change({ currentPassword: 123 })).status).toBe(400);
    expect(mocks.precheckPasswordChange).not.toHaveBeenCalled();
    expect(mocks.cookieSet).not.toHaveBeenCalled();
  });

  it("rate limits before looking up a forced-reset session", async () => {
    mocks.withRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterMs: 1000 });
    expect((await change(GOOD_INPUT)).status).toBe(429);
    expect(mocks.getApiSession).not.toHaveBeenCalled();
    expect(mocks.reservePasswordChangeAttempt).not.toHaveBeenCalled();
  });

  it("reissues this session's cookie so the user is not logged out by their own change", async () => {
    const result = await submit();

    expect(result.success).toBeTruthy();
    expect(mocks.cookieSet).toHaveBeenCalledWith(
      "vch_session",
      "fresh.token",
      expect.objectContaining({ httpOnly: true, path: "/", maxAge: 604_800 }),
    );
  });

  it("mints the replacement with mustChangePassword cleared", async () => {
    await submit();

    // The session that reached this action still says `true`; carrying it over
    // would send a forced-reset user straight back to this page.
    expect(mocks.createSessionToken).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "u1",
        username: "alice",
        mustChangePassword: false,
        currentTeamId: "team_a",
      }),
      // Same sign-in: the replacement keeps its identity, so the device stays one entry of the account's list.
      { credentialBinding: { fingerprint: "new-password-proof", epoch: 2 }, expiresAt: null, sessionId: "this-sign-in-sid-00001" },
    );
  });

  it("keeps a remember-me session's original expiry instead of cutting it to the default lifetime", async () => {
    const thirtyDaysAhead = Date.now() + 29 * 86_400_000;
    mocks.sessionTokenExpiresAt.mockReturnValue(thirtyDaysAhead);
    mocks.getConfiguredSessionTtlSeconds.mockImplementation(async (remember?: boolean) => (remember ? 2_592_000 : 604_800));

    await submit();

    expect(mocks.createSessionToken).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ expiresAt: thirtyDaysAhead }));
    const maxAge = mocks.cookieSet.mock.calls[0]![2].maxAge as number;
    expect(maxAge).toBeGreaterThan(28 * 86_400);
    expect(maxAge).toBeLessThanOrEqual(29 * 86_400);
  });

  it("tells the user what is wrong with the new password instead of showing validator JSON, without spending an attempt", async () => {
    const { ZodError } = await import("zod");
    mocks.precheckPasswordChange.mockRejectedValueOnce(new ZodError([{ code: "custom", path: ["confirmPassword"], message: "Passwords do not match" }]));
    const mismatch = await submit();
    expect(mismatch.error).toBe("accountPasswordPage.action.mismatch");

    mocks.precheckPasswordChange.mockRejectedValueOnce(new ZodError([{ code: "too_small", minimum: 8, origin: "string", inclusive: true, path: ["newPassword"], message: "Too short" }]));
    const tooShort = await submit();
    expect(tooShort.error).toBe("accountPasswordPage.action.invalidInput");

    // The policy and a reused temporary password are refused before the current password is checked.
    mocks.precheckPasswordChange.mockResolvedValueOnce("backend.password.minLength");
    expect((await submit()).error).toBe("backend.password.minLength");
    expect(mocks.reservePasswordChangeAttempt).not.toHaveBeenCalled();
    expect(mocks.changePassword).not.toHaveBeenCalled();
  });

  it("limits how often the current password can be tried, and charges only a wrong one", async () => {
    mocks.reservePasswordChangeAttempt.mockResolvedValueOnce(null);
    const result = await submit();
    expect(result.error).toBe("accountPasswordPage.action.tooManyAttempts");
    expect(mocks.changePassword).not.toHaveBeenCalled();
    expect(mocks.reservePasswordChangeAttempt).toHaveBeenCalledWith("u1");

    mocks.changePassword.mockResolvedValueOnce({ success: false, error: "wrong", reason: "currentPasswordIncorrect" });
    await submit();
    expect(mocks.settleAttempt).toHaveBeenLastCalledWith(true);

    mocks.changePassword.mockResolvedValueOnce({ success: false, error: "session changed" });
    await submit();
    expect(mocks.settleAttempt).toHaveBeenLastCalledWith(false);

    await submit();
    expect(mocks.settleAttempt).toHaveBeenLastCalledWith(false);
  });

  it("marks the cookie Secure behind an https proxy hop", async () => {
    mocks.headerGet.mockReturnValue("https, http");

    await submit();

    expect(mocks.cookieSet).toHaveBeenCalledWith(
      "vch_session",
      "fresh.token",
      expect.objectContaining({ secure: true }),
    );
  });

  it("does not touch the cookie when the change itself failed", async () => {
    mocks.changePassword.mockResolvedValue({ success: false, error: "Current password is incorrect" });

    const result = await submit();

    expect(result.error).toBe("Current password is incorrect");
    expect(mocks.createSessionToken).not.toHaveBeenCalled();
    expect(mocks.cookieSet).not.toHaveBeenCalled();
  });

  it("passes the verified session through and issues no cookie after credential revocation", async () => {
    const session = { userId: "u1", username: "alice", roles: [], mustChangePassword: true, currentTeamId: null };
    mocks.getApiSession.mockResolvedValueOnce(session);
    mocks.changePassword.mockRejectedValueOnce(new AuthError("Session revoked"));

    expect(await submit()).toMatchObject({ error: "Session revoked" });
    expect(mocks.changePassword.mock.calls[0]).toEqual([GOOD_INPUT, session]);
    expect(mocks.changePassword.mock.calls[0]![1]).toBe(session);
    expect(mocks.createSessionToken).not.toHaveBeenCalled();
    expect(mocks.cookieSet).not.toHaveBeenCalled();
  });
});
