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
  refreshedSessionResponse: vi.fn(async (_session: unknown, _request: Request, body: object) => Response.json(body)),
  revalidatePath: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/api-session", () => ({ getApiSession: mocks.getApiSession }));
vi.mock("@/lib/auth/service", () => ({
  changePassword: mocks.changePassword,
  precheckPasswordChange: mocks.precheckPasswordChange,
  reservePasswordChangeAttempt: mocks.reservePasswordChangeAttempt,
}));
vi.mock("@/lib/auth/refreshed-session-response", () => ({ refreshedSessionResponse: mocks.refreshedSessionResponse }));
vi.mock("@/lib/i18n/translations", () => ({
  getServerLocale: async () => "en",
  t: (key: string, _locale: string, vars?: { count?: number }) => (vars?.count ? `${key} ${vars.count}` : key),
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
    headers: { cookie: "csrf_token=token", "x-csrf-token": "token", ...headers },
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

const session = { userId: "u1", username: "alice", roles: ["operator"], mustChangePassword: true, currentTeamId: "team_a" };
const credentialBinding = { fingerprint: "new-password-proof", epoch: 2 };

describe("POST /api/account/password", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.withRateLimit.mockResolvedValue({ allowed: true });
    mocks.getApiSession.mockResolvedValue(session);
    mocks.changePassword.mockResolvedValue({ success: true, credentialBinding, revokedApiTokens: 0 });
    mocks.precheckPasswordChange.mockResolvedValue(null);
    mocks.settleAttempt.mockResolvedValue(undefined);
    mocks.reservePasswordChangeAttempt.mockResolvedValue({ settle: mocks.settleAttempt });
  });

  it("requires a browser session and valid JSON fields before checking the password", async () => {
    mocks.getApiSession.mockResolvedValueOnce(null);
    expect((await change(GOOD_INPUT)).status).toBe(401);
    expect((await change(GOOD_INPUT, { authorization: "Bearer token" })).status).toBe(403);
    expect(mocks.getApiSession).toHaveBeenCalledOnce();
    expect((await change(GOOD_INPUT, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect((await change({ currentPassword: 123 })).status).toBe(400);
    expect(mocks.precheckPasswordChange).not.toHaveBeenCalled();
    expect(mocks.refreshedSessionResponse).not.toHaveBeenCalled();
  });

  it("rate limits before looking up a forced-reset session", async () => {
    mocks.withRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterMs: 1000 });
    expect((await change(GOOD_INPUT)).status).toBe(429);
    expect(mocks.getApiSession).not.toHaveBeenCalled();
    expect(mocks.reservePasswordChangeAttempt).not.toHaveBeenCalled();
  });

  it("keeps this device signed in, against the new password", async () => {
    expect(await submit()).toEqual({ success: "accountPasswordPage.action.success" });
    expect(mocks.refreshedSessionResponse).toHaveBeenCalledExactlyOnceWith(session, expect.any(Request), expect.anything(), credentialBinding);
    // The expiry of the sign-in is kept under this very object.
    expect(mocks.refreshedSessionResponse.mock.calls[0]![0]).toBe(session);
  });

  it("says how many API tokens stopped working with the old password", async () => {
    mocks.changePassword.mockResolvedValueOnce({ success: true, credentialBinding, revokedApiTokens: 3 });
    expect(await submit()).toEqual({ success: "accountPasswordPage.action.successTokens 3" });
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

  it("does not touch the cookie when the change itself failed", async () => {
    mocks.changePassword.mockResolvedValue({ success: false, error: "Current password is incorrect" });

    const result = await submit();

    expect(result.error).toBe("Current password is incorrect");
    expect(mocks.refreshedSessionResponse).not.toHaveBeenCalled();
  });

  it("passes the verified session through and issues no cookie after credential revocation", async () => {
    mocks.changePassword.mockRejectedValueOnce(new AuthError("Session revoked"));

    expect(await submit()).toMatchObject({ error: "Session revoked" });
    expect(mocks.changePassword.mock.calls[0]).toEqual([GOOD_INPUT, session]);
    expect(mocks.changePassword.mock.calls[0]![1]).toBe(session);
    expect(mocks.refreshedSessionResponse).not.toHaveBeenCalled();
  });
});
