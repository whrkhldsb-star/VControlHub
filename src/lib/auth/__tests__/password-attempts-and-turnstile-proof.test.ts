/**
 * Fable UX audit, wave 4A — regression tests for the Shard 2 findings (servers, quick services, remote
 * desktop, password, settings) and their UX polish.
 *
 *   S2-P2-1   Quick Services: a queued job was followed for 8 seconds, then forgotten; failures said nothing
 *   S2-P2-2   Add VPS / Add SSH key in the all-customers view failed only after the form was filled in
 *   S2-P2-3   the duplicate-host guard ignored the port and the kind of node
 *   S2-P2-5   Windows nodes took only a public IPv4 literal, even from a platform administrator
 *   S2-P2-6   every remote-desktop failure read "connection failed"
 *   S2-P2-7   a server transfer listed its blockers only after it was confirmed, and refused stale pages vaguely
 *   S2-P2-8   one SSH terminal per server; a connected shell closed on a misclick
 *   S2-P2-10  policy mistakes spent the five tries of the current password
 *   S2-P2-12  SMTP and Telegram could not be tested before the first real alert
 *   S2-P2-13  the approval-policy preview asked for raw server ids
 *   S2-P2-15  Turnstile could be turned on with a pair of keys that refuses every login
 *   polish    batch limit message, direct-gateway audit domain, login detail/username, 2FA paste, settings diff
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
    create: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    job: model(), team: model(), server: model(), setting: model(), user: model(), storageNode: model(),
    imageUpload: model(), agentFileCall: model(), auditLog: model(), quickService: model(),
  };
});
const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  createServerProfile: vi.fn(),
  createSshKey: vi.fn(),
  setServerDirectGatewayEnabled: vi.fn(),
  audit: vi.fn(async () => undefined),
  resolve: vi.fn(),
  impact: vi.fn(),
  bindings: vi.fn(),
  fileProxies: vi.fn(),
  pendingWrites: vi.fn(),
  sendEmail: vi.fn(),
  sendTelegram: vi.fn(),
  csrf: vi.fn(),
  refresh: vi.fn(),
  notify: vi.fn(async () => undefined),
  dockerStatus: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/auth/authorization", () => ({ requirePermission: mocks.requirePermission, sessionHasPermission: () => true }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.audit, auditSystemAction: mocks.audit }));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: mocks.csrf }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/security/outbound-dns", () => ({ resolveOutboundAddresses: mocks.resolve, normalizedHostname: (h: string) => h }));
vi.mock("@/lib/notification/email", async (original) => ({
  ...(await original<typeof import("@/lib/notification/email")>()),
  sendEmail: mocks.sendEmail,
}));
vi.mock("@/lib/settings/telegram-transport", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/settings/telegram-transport")>(), sendTelegramMessage: mocks.sendTelegram }));
import { t as serviceT } from "@/lib/i18n/service-translations";

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.$queryRaw.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/* ── S2-P2-10 Forced password change ────────────────────────────── */

describe("S2-P2-10 · only a wrong current password spends one of the tries", () => {
  beforeEach(() => {
    db.setting.findUnique.mockResolvedValue(null);
  });

  it("refuses the policy, a mismatch and the temporary password before any try is spent", async () => {
    const { precheckPasswordChange } = await import("@/lib/auth/service");
    db.user.findUnique.mockResolvedValue({ mustChangePassword: true });
    await expect(precheckPasswordChange({ currentPassword: "Temp1234", newPassword: "Temp1234", confirmPassword: "Temp1234" }, { userId: "u" }))
      .resolves.toBe(serviceT("backend.auth.temporaryPasswordReused"));
    await expect(precheckPasswordChange({ currentPassword: "Temp1234", newPassword: "lowercase1", confirmPassword: "lowercase1" }, { userId: "u" }))
      .resolves.toBe(serviceT("backend.password.uppercase"));
    await expect(precheckPasswordChange({ currentPassword: "Temp1234", newPassword: "Abcdefgh1", confirmPassword: "Abcdefgh2" }, { userId: "u" }))
      .rejects.toThrow();
    await expect(precheckPasswordChange({ currentPassword: "Temp1234", newPassword: "Abcdefgh1", confirmPassword: "Abcdefgh1" }, { userId: "u" }))
      .resolves.toBeNull();
  });

  it("charges a try only when it fails, and refuses the sixth failure in the window", async () => {
    const { reservePasswordChangeAttempt } = await import("@/lib/auth/service");
    const user = `u_${Math.random().toString(36).slice(2)}`;
    for (let i = 0; i < 10; i++) {
      const attempt = await reservePasswordChangeAttempt(user);
      await attempt!.settle(false);
    }
    for (let i = 0; i < 5; i++) {
      const attempt = await reservePasswordChangeAttempt(user);
      expect(attempt).not.toBeNull();
      await attempt!.settle(true);
    }
    await expect(reservePasswordChangeAttempt(user)).resolves.toBeNull();
  });

  it("lists the platform's rules, and the temporary-password rule only for a forced change", async () => {
    const { passwordPolicyRules } = await import("@/app/account/password/policy-rules");
    const policy = { minLength: 12, requireUppercase: true, requireNumber: false, requireSpecial: true };
    expect(passwordPolicyRules(policy, "en", true)).toEqual([
      "At least 12 characters", "At least one uppercase letter", "At least one special character (such as !@#$%)", "Different from the temporary password",
    ]);
    expect(passwordPolicyRules(policy, "en", false)).toHaveLength(3);
  });
});

/* ── S2-P2-15 Turnstile ─────────────────────────────────────────── */

describe("S2-P2-15 · Turnstile is turned on only with a pair of keys seen to work", () => {
  it("asks for a proof when the pair in force would change to an active one", async () => {
    const { turnstileProbeNeeded } = await import("@/lib/auth/turnstile");
    const off = { siteKey: "", secretKey: "" };
    expect(turnstileProbeNeeded(off, { siteKey: "0xSITE", secretKey: "0xSECRET" })).toBe(true);
    expect(turnstileProbeNeeded({ siteKey: "0xSITE", secretKey: "0xSECRET" }, { siteKey: "0xNEW", secretKey: "0xSECRET" })).toBe(true);
    expect(turnstileProbeNeeded({ siteKey: "0xSITE", secretKey: "0xSECRET" }, { siteKey: "0xSITE", secretKey: "0xSECRET" })).toBe(false);
    // Turning it off (either key cleared) never needs one.
    expect(turnstileProbeNeeded({ siteKey: "0xSITE", secretKey: "0xSECRET" }, { siteKey: "", secretKey: "0xSECRET" })).toBe(false);
    const { turnstileProbeRequired } = await import("@/app/settings/settings-section-extras");
    expect(turnstileProbeRequired({ "security.turnstileSiteKey": "0xNEW", "security.turnstileSecretKey": "***" }, { "security.turnstileSiteKey": "0xOLD", "security.turnstileSecretKey": "***" })).toBe(true);
    expect(turnstileProbeRequired({ "security.turnstileSiteKey": "0xOLD", "security.turnstileSecretKey": "***" }, { "security.turnstileSiteKey": "0xOLD", "security.turnstileSecretKey": "***" })).toBe(false);
  });

  it("verifies the browser's token with the candidate secret and fails closed when Cloudflare cannot answer", async () => {
    const { verifyTurnstileProbe } = await import("@/lib/auth/turnstile");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(verifyTurnstileProbe({ siteKey: "0xSITE", secretKey: " 0xSECRET " }, "token")).resolves.toEqual({ ok: true });
    const sent = fetchMock.mock.calls[0] as unknown as [string, { body: URLSearchParams }];
    expect(sent[1].body.get("secret")).toBe("0xSECRET");
    expect(sent[1].body.get("response")).toBe("token");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] })));
    await expect(verifyTurnstileProbe({ siteKey: "0xSITE", secretKey: "0xOTHER" }, "token")).resolves.toEqual({ ok: false, reason: "rejected", codes: "invalid-input-response" });
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(verifyTurnstileProbe({ siteKey: "0xSITE", secretKey: "0xSECRET" }, "token")).resolves.toEqual({ ok: false, reason: "unreachable" });
    await expect(verifyTurnstileProbe({ siteKey: "0xSITE", secretKey: "0xSECRET" }, "")).resolves.toEqual({ ok: false, reason: "missing" });
  });
});
