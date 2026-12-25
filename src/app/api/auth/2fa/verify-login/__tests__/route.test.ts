import { beforeEach, describe, expect, it, vi } from "vitest";

const { cookiesMock, verifyPending2faTokenMock, createSessionTokenMock, getConfiguredSessionTtlSecondsMock, generateCsrfTokenMock, verifyTotpMock, prismaMock, auditUserActionMock, auditSystemActionMock, checkRateLimitMock, getClientIpMock, isAccountLockedMock, recordLoginFailureMock, clearLoginFailureMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  verifyPending2faTokenMock: vi.fn(),
  createSessionTokenMock: vi.fn(),
  getConfiguredSessionTtlSecondsMock: vi.fn(),
  generateCsrfTokenMock: vi.fn(),
  verifyTotpMock: vi.fn(),
  prismaMock: { $transaction: vi.fn(), $queryRaw: vi.fn(), user: { findUnique: vi.fn(), updateMany: vi.fn() } },
  auditUserActionMock: vi.fn(),
  auditSystemActionMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  getClientIpMock: vi.fn(),
  isAccountLockedMock: vi.fn(),
  recordLoginFailureMock: vi.fn(),
  clearLoginFailureMock: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("@/lib/auth/session", () => ({
  verifyPending2faToken: verifyPending2faTokenMock,
  createSessionToken: createSessionTokenMock,
  getConfiguredSessionTtlSeconds: getConfiguredSessionTtlSecondsMock,
  getSessionCookieName: () => "vcontrolhub_session",
  getPending2faCookieName: () => "vcontrolhub_pending_2fa",
}));
vi.mock("@/lib/auth/csrf", () => ({
  generateCsrfToken: generateCsrfTokenMock,
  getCsrfCookieName: () => "vcontrolhub_csrf",
}));
vi.mock("otplib", () => ({ verify: verifyTotpMock }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/auth/two-factor-secret", () => ({
  // Production opens AES-GCM; tests treat "sealed:" prefix as ciphertext.
  openTwoFactorSecret: (stored: string) =>
    typeof stored === "string" && stored.startsWith("sealed:")
      ? stored.slice("sealed:".length)
      : stored,
  sealTwoFactorSecret: (secret: string) => `sealed:${secret}`,
}));
vi.mock("@/lib/auth/two-factor-recovery", () => ({
  normalizeTwoFactorRecoveryCode: (code: string) => (/^[A-Z2-9-]+$/i.test(code) ? code.replaceAll("-", "").toUpperCase() : null),
  findMatchingTwoFactorRecoveryCode: (code: string, stored: unknown) =>
    Array.isArray(stored) && code === "ABCD-EFGH-JKLM" ? stored[0] ?? null : null,
}));
vi.mock("@/lib/auth/audit-log", () => ({
  auditUserAction: auditUserActionMock,
  auditSystemAction: auditSystemActionMock,
}));
vi.mock("@/lib/rate-limit", () => ({
  LOGIN_RATE_LIMIT: { windowMs: 1, max: 5 },
  checkRateLimitAsync: checkRateLimitMock,
  getClientIp: getClientIpMock,
  rateLimitIpKey: (ip: string | null | undefined) => (ip?.trim() || "unknown").toLowerCase(),
  isAccountLockedAsync: isAccountLockedMock,
  settleLoginAttemptAsync: vi.fn(async () => undefined),
  clearLoginFailureAsync: clearLoginFailureMock,
}));
vi.mock("@/lib/auth/login-lockout", () => ({
  reserveLoginAttemptAsync: vi.fn(async () => ({
    reserved: true,
    reservation: { ticket: "t1", clientKey: "k1", accountKey: "k2", clientFailures: 5, accountFailures: 25, lockoutMs: 900_000 },
  })),
  recordLoginFailureAsync: recordLoginFailureMock,
}));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ error: vi.fn() }) }));

import { DB_UTC_NOW } from "@/lib/db/utc-now";
import { POST } from "../route";

const sessionPayload = {
  userId: "u_1",
  username: "admin",
  roles: ["admin"],
  mustChangePassword: false,
  currentTeamId: null,
  credentialBinding: { fingerprint: "proved-password", epoch: 3 },
};

describe("POST /api/auth/2fa/verify-login", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cookiesMock.mockResolvedValue({ get: vi.fn(() => ({ value: "pending-token" })), delete: vi.fn() });
    checkRateLimitMock.mockReturnValue({ allowed: true });
    getClientIpMock.mockReturnValue("127.0.0.1");
    verifyPending2faTokenMock.mockResolvedValue(sessionPayload);
    prismaMock.user.findUnique.mockResolvedValue({
      twoFactorEnabled: true,
      twoFactorSecret: "secret",
      status: "ACTIVE",
      username: "admin",
      mustChangePassword: false,
      currentTeamId: null,
      twoFactorRecoveryCodes: ["recovery-hash"],
      roles: [{ role: { key: "admin" } }],
    });
    verifyTotpMock.mockReturnValue({ valid: true, timeStep: 12345678 });
    prismaMock.user.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.$transaction.mockImplementation(fn => fn(prismaMock));
    prismaMock.$queryRaw.mockResolvedValue([{ remaining: [] }]);
    auditUserActionMock.mockResolvedValue(undefined);
    createSessionTokenMock.mockResolvedValue("session-token");
    getConfiguredSessionTtlSecondsMock.mockResolvedValue(7 * 24 * 60 * 60);
    generateCsrfTokenMock.mockReturnValue("csrf-token");
    isAccountLockedMock.mockResolvedValue({ locked: false });
    recordLoginFailureMock.mockResolvedValue({ locked: false, failCount: 1 });
    clearLoginFailureMock.mockResolvedValue(undefined);
  });

  it("preserves prior failures when the verified password binding cannot be exchanged", async () => {
    createSessionTokenMock.mockRejectedValueOnce(new Error("binding changed"));
    const res = await POST(new Request("https://hub.example/api/auth/2fa/verify-login", { method: "POST", body: JSON.stringify({ code: "123456" }) }));
    expect(res.ok).toBe(false);
    expect(clearLoginFailureMock).not.toHaveBeenCalled();
  });

  it("answers a wrong code in the language of the sign-in page", async () => {
    // The route is not behind withApiRoute: its messages had no request to read a language from and were English
    // for everyone, on the one screen every user with two-factor authentication sees.
    verifyTotpMock.mockResolvedValue({ valid: false });
    recordLoginFailureMock.mockResolvedValue({ locked: false, failCount: 1 });
    const ask = async (headers: Record<string, string>) => {
      const response = await POST(new Request("https://hub.example/api/auth/2fa/verify-login", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ code: "123456" }) }));
      return (await response.json()).message as string;
    };
    expect(await ask({ cookie: "vps-locale=zh" })).toBe("验证码错误");
    expect(await ask({ "accept-language": "zh-CN,zh;q=0.9" })).toBe("验证码错误");
    expect(await ask({ cookie: "vps-locale=en" })).toBe("Verification code is incorrect");
  });

  it("counts second-factor attempts in their own rate-limit bucket", async () => {
    // Keyed by the bare IP it shared one window with the AI chat (20 a
    // minute): five chat messages locked every 2FA check from that address out.
    const request = new Request("http://localhost/api/auth/2fa/verify-login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ code: "123456" }),
    });
    await POST(request);
    expect(checkRateLimitMock).toHaveBeenCalledWith("login:2fa:127.0.0.1", expect.anything());
  });

  it("sets session, csrf and pending-clear cookies as separate Set-Cookie headers", async () => {
    const response = await POST(new Request("https://app.example.test/api/auth/2fa/verify-login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({ code: "123456" }),
    }));

    expect(response.status).toBe(200);
    expect(createSessionTokenMock).toHaveBeenCalledWith(
      {
        userId: "u_1",
        username: "admin",
        roles: ["admin"],
        mustChangePassword: false,
        currentTeamId: null,
      },
      { remember: false, ttlSeconds: 604800, credentialBinding: sessionPayload.credentialBinding, lastRecoveryCode: false }, prismaMock,
    );
    expect(getConfiguredSessionTtlSecondsMock).toHaveBeenCalledWith(false);
    const setCookies = response.headers.getSetCookie();
    expect(setCookies).toHaveLength(3);
    expect(setCookies[0]).toContain("vcontrolhub_session=session-token");
    expect(setCookies[0]).toContain("HttpOnly");
    expect(setCookies[0]).toContain("Secure");
    expect(setCookies[0]).toContain("Max-Age=604800");
    expect(setCookies[1]).toContain("vcontrolhub_csrf=csrf-token");
    expect(setCookies[1]).toContain("Secure");
    expect(setCookies[1]).toContain("Max-Age=604800");
    expect(setCookies[2]).toContain("vcontrolhub_pending_2fa=");
    expect(setCookies[2]).toContain("Max-Age=0");
  });

  it("retains the pending cookie when its database check fails", async () => {
    const remove = vi.fn();
    cookiesMock.mockResolvedValueOnce({ get: () => ({ value: "pending" }), delete: remove });
    verifyPending2faTokenMock.mockRejectedValueOnce(new Error("temporary database failure"));
    const response = await POST(new Request("https://hub.test/api/auth/2fa/verify-login", {
      method: "POST", body: JSON.stringify({ code: "123456" }),
    }));
    expect(response.status).toBe(500);
    expect(remove).not.toHaveBeenCalled();
    expect(response.headers.has("set-cookie")).toBe(false);
  });

  it("reloads live roles from DB instead of trusting the pending-2fa token snapshot", async () => {
    verifyPending2faTokenMock.mockResolvedValueOnce({
      ...sessionPayload,
      roles: ["admin", "operator"],
      username: "stale-name",
      mustChangePassword: true,
    });
    prismaMock.user.findUnique.mockResolvedValueOnce({
      twoFactorEnabled: true,
      twoFactorSecret: "secret",
      status: "ACTIVE",
      username: "admin",
      mustChangePassword: false,
      currentTeamId: "team_1",
      teamMembership: { teamId: "team_1", team: { deletedAt: null }, identityTemplate: { permissions: [] } },
      roles: [{ role: { key: "viewer" } }],
    });

    const response = await POST(new Request("https://app.example.test/api/auth/2fa/verify-login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({ code: "123456" }),
    }));

    expect(response.status).toBe(200);
    expect(createSessionTokenMock).toHaveBeenCalledWith(
      {
        userId: "u_1",
        username: "admin",
        // The live membership decides; an old role key grants nothing.
        roles: [],
        mustChangePassword: false,
        currentTeamId: "team_1",
      },
      { remember: false, ttlSeconds: 604800, credentialBinding: sessionPayload.credentialBinding, lastRecoveryCode: false }, prismaMock,
    );
  });

  it("rejects when the user is disabled after password login but before 2FA", async () => {
    prismaMock.user.findUnique.mockResolvedValueOnce({
      twoFactorEnabled: true,
      twoFactorSecret: "secret",
      status: "DISABLED",
      username: "admin",
      mustChangePassword: false,
      currentTeamId: null,
      roles: [{ role: { key: "admin" } }],
    });

    const response = await POST(new Request("https://app.example.test/api/auth/2fa/verify-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "123456" }),
    }));

    expect(response.status).toBe(401);
    expect(createSessionTokenMock).not.toHaveBeenCalled();
  });

  it("preserves remember-me across 2FA and sets 30-day cookies", async () => {
    verifyPending2faTokenMock.mockResolvedValueOnce({ ...sessionPayload, remember: true });
    getConfiguredSessionTtlSecondsMock.mockResolvedValueOnce(30 * 24 * 60 * 60);

    const response = await POST(new Request("https://app.example.test/api/auth/2fa/verify-login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({ code: "123456" }),
    }));

    expect(response.status).toBe(200);
    expect(createSessionTokenMock).toHaveBeenCalledWith(
      {
        userId: "u_1",
        username: "admin",
        roles: ["admin"],
        mustChangePassword: false,
        currentTeamId: null,
      },
      { remember: true, ttlSeconds: 2592000, credentialBinding: sessionPayload.credentialBinding, lastRecoveryCode: false }, prismaMock,
    );
    expect(getConfiguredSessionTtlSecondsMock).toHaveBeenCalledWith(true);
    const cookies = response.headers.getSetCookie().join("\n");
    expect(cookies).toContain("vcontrolhub_session=session-token");
    expect(cookies).toContain("vcontrolhub_csrf=csrf-token");
    expect(cookies).toContain("Max-Age=2592000");
  });

  it("accepts a recovery code once and atomically removes it", async () => {
    verifyTotpMock.mockReturnValueOnce({ valid: false });

    const response = await POST(new Request("https://app.example.test/api/auth/2fa/verify-login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({ code: "ABCD-EFGH-JKLM" }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, recoveryGrace: true });
    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(expect.anything(), "recovery-hash", DB_UTC_NOW, "u_1", "secret", "recovery-hash");
    expect(auditUserActionMock).toHaveBeenCalledWith(
      "u_1",
      "auth.login_2fa_recovery_ok",
      expect.any(Object),
      undefined,
      null,
    );
  });
});
