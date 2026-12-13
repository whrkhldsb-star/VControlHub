import { randomUUID } from "node:crypto";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    user: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn() }, role: { findUnique: vi.fn() },
    revokedSession: { findUnique: vi.fn(), createMany: vi.fn() },
    apiToken: { count: vi.fn().mockResolvedValue(0) },
    setting: { findUnique: vi.fn(), findMany: vi.fn() },
  },
  jar: new Map<string, string>(), csrf: vi.fn(), publish: vi.fn(), revoke: vi.fn(), audit: vi.fn(), checkSecret: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: io.db, isUniqueViolation: () => false }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => io.jar.has(name) ? { value: io.jar.get(name) } : undefined, delete: (name: string) => io.jar.delete(name) }) }));
vi.mock("next/navigation", async original => ({ ...await original<typeof import("next/navigation")>(), useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: io.csrf }));
vi.mock("@/lib/http/api-client", async original => ({
  ...await original<typeof import("@/lib/http/api-client")>(),
  api: {
    post: (url: string, body?: unknown) => io.csrf(url, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }),
  },
}));
vi.mock("@/lib/auth/session", async original => ({ ...await original<typeof import("@/lib/auth/session")>(), revokeSessionToken: io.revoke }));
vi.mock("@/lib/ws/session-signout", () => ({ publishSessionSignout: io.publish }));
vi.mock("@/lib/auth/audit-log", async original => ({ ...await original<typeof import("@/lib/auth/audit-log")>(), auditUserAction: io.audit, auditSystemAction: io.audit }));
vi.mock("@/lib/settings/turnstile-client", () => ({ checkTurnstileSecret: io.checkSecret }));
vi.mock("@/lib/settings/runtime", async original => ({ ...await original<typeof import("@/lib/settings/runtime")>(),
  getRuntimeSettingNumbers: () => ({ "security.loginLockoutClientFailures": 5, "security.loginLockoutAccountFailures": 25, "security.loginLockoutMinutes": 15 }),
  getRuntimeSettingNumber: async () => 2592000,
}));

import { POST as signOut } from "@/app/api/auth/signout/route";
import { POST as verifyLogin } from "@/app/api/auth/2fa/verify-login/route";
import { POST as disable } from "@/app/api/auth/2fa/disable/route";
import { POST as regenerate } from "@/app/api/auth/2fa/recovery-codes/route";
import AccountSecurityPage from "@/app/account/security/page";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { requireApiSession } from "@/lib/auth/api-session";
import { requireSession } from "@/lib/auth/require-session";
import { consumeSessionRecoveryGrace, createPending2faToken, createSessionToken, getPending2faCookieName, getSessionCookieName, revokePending2faToken,
  sessionRecoveryGraceExpiresAt, verifySessionToken, type SessionPayload } from "@/lib/auth/session";
import { changeTwoFactorWithProof } from "@/lib/auth/two-factor-settings";
import { createTwoFactorRecoveryCodes } from "@/lib/auth/two-factor-recovery";
import { AuthError } from "@/lib/errors";
import { type Tx } from "@/lib/system/import-executors";

const password = "Correct-Horse-2026!";
const hash = "$2b$10$ZAk5O217C6lIUnIMqL4ziOWPuJ5vaN..6E03YQfAsRK6QzDusx6lW";
const seed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
let clientNumber = 0;
function account(mustChangePassword = false) {
  return { id: randomUUID(), username: "operator", status: "ACTIVE", passwordHash: hash, sessionEpoch: 4, mustChangePassword,
    currentTeamId: null, teamMembership: null, roles: [{ role: { key: "admin" } }], twoFactorEnabled: true, twoFactorSecret: seed, twoFactorRecoveryCodes: [] as string[] };
}
function payload(row: ReturnType<typeof account>): SessionPayload {
  return { userId: row.id, username: row.username, mustChangePassword: row.mustChangePassword, roles: ["admin"], currentTeamId: null };
}
const post = (path: string, body?: unknown, cookie = "vps-locale=en") => new Request(`http://localhost${path}`, {
  method: "POST", headers: { cookie, accept: "application/json", "content-type": "application/json", "x-forwarded-for": `192.0.2.${clientNumber}` }, body: JSON.stringify(body),
});
function responseToken(response: Response) {
  const name = getSessionCookieName() + "=";
  return response.headers.getSetCookie().find(entry => entry.startsWith(name))?.slice(name.length).split(";")[0];
}
function useRevocations(rows: Set<string>) {
  return { findUnique: vi.fn(async ({ where }: { where: { sid: string } }) => rows.has(where.sid) ? { sid: where.sid } : null),
    createMany: vi.fn(async ({ data }: { data: { sid: string }[] }) => {
      const size = rows.size;
      for (const { sid } of data) rows.add(sid);
      return { count: rows.size - size };
    }) };
}
beforeEach(() => {
  vi.resetAllMocks();
  clientNumber++; vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
  io.jar.clear(); io.jar.set("vps-locale", "en");
  io.db.setting.findUnique.mockResolvedValue(null);
  io.db.setting.findMany.mockResolvedValue([]);
  io.db.revokedSession.findUnique.mockResolvedValue(null);
  io.db.$queryRaw.mockImplementation(async (parts: TemplateStringsArray, inputs: string) => {
    if (!parts.join("?").includes('AS "roleKeys"')) return [];
    const row: ReturnType<typeof account> | null = await io.db.user.findUnique();
    if (!row) return [];
    return Promise.all((JSON.parse(inputs) as [string, string | null, string][]).map(async ([, selectedTeamId, sid]) => ({ ...row,
      roleKeys: row.roles.map(({ role }) => role.key), selectedTeamId, memberTeamId: null, identityPermissions: null,
      revoked: !!await io.db.revokedSession.findUnique({ where: { sid } }) })));
  });
  io.db.role.findUnique.mockResolvedValue({ id: "admin-role" });
  io.audit.mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("S1-P2-3: sign-out revokes the same cookie it authenticated", () => {
  it.each([true, false])("announces only the last preferred cookie and reports durable confirmation=%s", async confirmed => {
    const row = account(); io.db.user.findUnique.mockResolvedValue(row);
    const one = await createSessionToken(payload(row)), two = await createSessionToken(payload(row));
    const name = getSessionCookieName(), host = `__Host-${name}`;
    io.revoke.mockResolvedValue(confirmed);
    const res = await signOut(post("/api/auth/signout", undefined, `vps-locale=en; ${name}=${one}; ${host}=unused; ${host}=${two}; ${name}=${one}`));
    expect(io.revoke).toHaveBeenCalledExactlyOnceWith(two, row.id);
    expect(io.publish).toHaveBeenCalledExactlyOnceWith(row.id, two);
    expect(res.status).toBe(confirmed ? 200 : 503);
    expect(await res.json()).toMatchObject(confirmed ? { signedOut: true } : { signedOut: false, revoked: false, revocationPending: true });
    expect(res.headers.getSetCookie().some(cookie => cookie.startsWith(`${name}=;`))).toBe(true);
  });
});

/** Physical copies represent separate committed and transaction-local rows. An exception discards the draft. */
function loginDatabase(n: number, forcePassword = false) {
  const row = account(forcePassword), codes = createTwoFactorRecoveryCodes(n);
  row.twoFactorRecoveryCodes = codes.hashes;
  let revoked = new Set<string>();
  const hooks = { beforeTransaction: async () => {}, failRetirement: false };
  io.db.user.findUnique.mockImplementation(async () => ({ ...row }));
  io.db.revokedSession.findUnique.mockImplementation(args => useRevocations(revoked).findUnique(args));
  io.db.revokedSession.createMany.mockImplementation(args => useRevocations(revoked).createMany(args));
  io.db.$transaction.mockImplementation(async run => {
    await hooks.beforeTransaction();
    const draft = { ...row, twoFactorRecoveryCodes: [...row.twoFactorRecoveryCodes] }, claims = new Set(revoked);
    const tx = { revokedSession: useRevocations(claims), user: { findUnique: async () => ({ ...draft }), updateMany: async ({ data }: { data: Record<string, unknown> }) => {
      if (data.sessionEpoch) draft.sessionEpoch++;
      if (data.twoFactorEnabled === false) draft.twoFactorEnabled = false;
      if (Array.isArray(data.twoFactorRecoveryCodes)) draft.twoFactorRecoveryCodes = data.twoFactorRecoveryCodes;
      return { count: 1 };
    } }, apiToken: { updateMany: async () => { if (hooks.failRetirement) throw new Error("database unavailable"); return { count: 0 }; } },
    $queryRaw: async (parts: TemplateStringsArray, fingerprint: string) => {
      if (!parts.join("?").includes('RETURNING "twoFactorRecoveryCodes"')) return [{ id: row.id }];
      if (!draft.twoFactorRecoveryCodes.includes(fingerprint)) return [];
      draft.twoFactorRecoveryCodes = draft.twoFactorRecoveryCodes.filter(h => h !== fingerprint);
      return [{ remaining: draft.twoFactorRecoveryCodes }];
    } };
    const result = await run(tx); Object.assign(row, draft); revoked = claims; return result;
  });
  const pending = async () => {
    const token = await createPending2faToken(payload(row)); io.jar.set(getPending2faCookieName(), token); return token;
  };
  const exchange = (code: string) => verifyLogin(post("/api/auth/2fa/verify-login", { code }));
  return { row, codes, hooks, pending, exchange, recoveryClaims: () => [...revoked].filter(key => key.startsWith("2fa-recovery:")) };
}

describe("S1-P2-6: atomic second-factor exchange", () => {
  it.each(["cancellation", "expiry"])("retains the last code if %s wins after the initial pending-cookie read", async outcome => {
    const db = loginDatabase(1), pending = await db.pending();
    db.hooks.beforeTransaction = async () => {
      if (outcome === "cancellation") expect(await revokePending2faToken(pending)).toBe(true);
      else vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    };
    const res = await db.exchange(db.codes.codes[0]!);
    expect(res.status).toBe(401); expect(responseToken(res)).toBeUndefined();
    expect(db.row.twoFactorRecoveryCodes).toEqual(db.codes.hashes);
  });
});

describe("S1-P2-7: final-code recovery is time-limited and belongs to one sign-in", () => {
  it("uses the authoritative post-update count and signs no grant for earlier codes or an ordinary sign-in", async () => {
    const db = loginDatabase(3); await db.pending();
    const first = await db.exchange(db.codes.codes[0]!);
    expect(await first.json()).toEqual({ success: true });
    expect(sessionRecoveryGraceExpiresAt(await verifySessionToken(responseToken(first)!))).toBeUndefined();
    await db.pending();
    // A different pending login spends the penultimate code after this route loaded all hashes.
    db.hooks.beforeTransaction = async () => { db.row.twoFactorRecoveryCodes = [...db.row.twoFactorRecoveryCodes.filter(h => h !== db.codes.hashes[1]), "v2:unreadable"]; };
    const last = await db.exchange(db.codes.codes[2]!);
    expect(await last.json()).toEqual({ success: true, recoveryGrace: true });
    const until = sessionRecoveryGraceExpiresAt(await verifySessionToken(responseToken(last)!));
    expect(until).toBeGreaterThan(Date.now()); expect(until).toBeLessThanOrEqual(Date.now() + 600_000);
    const other = await createSessionToken(payload(db.row)); io.jar.set(getSessionCookieName(), other);
    expect((await disable(post("/api/auth/2fa/disable", { currentPassword: password }))).status).toBe(400);
    expect(db.recoveryClaims()).toEqual([]);
  });
  it.each([
    ["disable", false], ["regenerate", false], ["disable", true], ["regenerate", true],
  ] as const)("accepts one password-proved %s from account security (mustChangePassword=%s)", async (operation, forcePassword) => {
    const db = loginDatabase(1, forcePassword); await db.pending();
    const login = await db.exchange(db.codes.codes[0]!);
    expect(login.status).toBe(200);
    const token = responseToken(login)!; io.jar.set(getSessionCookieName(), token);
    const session = await verifySessionToken(token);
    expect(await requireSession("/account/security")).toMatchObject({ userId: db.row.id });
    if (forcePassword) {
      await expect(requireSession("/users")).rejects.toThrow();
      expect(await requireApiSession()).toMatchObject({ status: 403 });
    } else expect(await requireApiSession()).toMatchObject({ userId: db.row.id });
    const route = operation === "disable" ? disable : regenerate, path = `/api/auth/2fa/${operation === "disable" ? "disable" : "recovery-codes"}`;
    const submit = (proof: object) => route(post(path, proof));
    if (forcePassword) expect((await submit({ code: "123456" })).status).toBe(403);
    expect((await submit({ currentPassword: "incorrect" })).status).toBe(400);
    expect(db.recoveryClaims()).toEqual([]);
    if (operation === "disable") {
      db.hooks.failRetirement = true;
      expect((await submit({ currentPassword: password })).status).toBe(500);
      expect(db.recoveryClaims()).toEqual([]); expect(db.row.sessionEpoch).toBe(4);
      db.hooks.failRetirement = false;
    }
    // Connect the page's actual password field to the real API route and its guard.
    let refreshed: string | undefined;
    io.csrf.mockImplementation(async (url: string, init: RequestInit) => {
      expect(url).toBe(path); expect(JSON.parse(String(init.body))).toEqual({ currentPassword: password });
      const result = await route(post(url, JSON.parse(String(init.body))));
      expect(result.status).toBe(200); refreshed = responseToken(result); return result.json();
    });
    renderWithI18n(await AccountSecurityPage(), { locale: "en" });
    expect(screen.getByText(/just used your last recovery code/i)).toBeInTheDocument();
    const action = operation === "disable" ? "Disable 2FA" : "Regenerate recovery codes";
    fireEvent.click(screen.getByRole("button", { name: action }));
    fireEvent.change(screen.getByLabelText(/current password/i), { target: { value: password } });
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(db.recoveryClaims()).toHaveLength(1));
    expect(db.row.sessionEpoch).toBe(5);
    if (operation === "regenerate") expect(await screen.findByText("I saved them securely")).toBeInTheDocument();
    else expect(await screen.findByText("Disabled")).toBeInTheDocument();
    expect((await submit({ currentPassword: password })).status).toBe(401);
    await expect(changeTwoFactorWithProof(session, { currentPassword: password }, () => ({ data: {}, value: 1 }))).rejects.toBeInstanceOf(AuthError);
    expect(refreshed).toBeTruthy(); io.jar.set(getSessionCookieName(), refreshed!);
    if (forcePassword) await expect(requireSession("/account/security")).rejects.toThrow();
    else expect(await requireSession("/account/security")).toMatchObject({ userId: db.row.id });
    expect(sessionRecoveryGraceExpiresAt(await verifySessionToken(refreshed!))).toBeUndefined();
    expect((await submit({ currentPassword: password })).status).toBe(forcePassword ? 403 : 400);
  });
  it("does not transfer the grant to another user, or accept it after expiry or single-device sign-out", async () => {
    const db = loginDatabase(1); await db.pending();
    const token = responseToken(await db.exchange(db.codes.codes[0]!))!, session = await verifySessionToken(token);
    const until = sessionRecoveryGraceExpiresAt(session)!;
    session.userId = "other"; expect(sessionRecoveryGraceExpiresAt(session)).toBeUndefined();
    io.jar.set(getSessionCookieName(), token);
    const clock = vi.spyOn(Date, "now").mockReturnValue(until);
    expect((await regenerate(post("/api/auth/2fa/recovery-codes", { currentPassword: password }))).status).toBe(400);
    clock.mockRestore();
    const real = await vi.importActual<typeof import("@/lib/auth/session")>("@/lib/auth/session");
    expect(await real.revokeSessionToken(token, db.row.id)).toBe(true);
    expect((await disable(post("/api/auth/2fa/disable", { currentPassword: password }))).status).toBe(401);
    expect(db.recoveryClaims()).toEqual([]);
  });
  it("cannot claim one sign-in twice, even before the epoch changes", async () => {
    const db = loginDatabase(1); await db.pending();
    const token = responseToken(await db.exchange(db.codes.codes[0]!))!;
    const first = await verifySessionToken(token), copy = await verifySessionToken(token);
    const claim = (session: SessionPayload) => io.db.$transaction((tx: Tx) => consumeSessionRecoveryGrace(tx, session));
    expect(await claim(first)).toBe(true);
    expect(await claim(copy)).toBe(false);
    expect(db.recoveryClaims()).toHaveLength(1);
  });
  it.each(["password", "epoch"])("refuses a previously verified grant if the %s changes before the locked write", async rotation => {
    const db = loginDatabase(1); await db.pending();
    io.jar.set(getSessionCookieName(), responseToken(await db.exchange(db.codes.codes[0]!))!);
    db.hooks.beforeTransaction = async () => {
      if (rotation === "password") db.row.passwordHash = hash.replace("$2b$", "$2a$"); else db.row.sessionEpoch++;
    };
    expect((await regenerate(post("/api/auth/2fa/recovery-codes", { currentPassword: password }))).status).toBe(401);
    expect(db.recoveryClaims()).toEqual([]); expect(db.row.twoFactorRecoveryCodes).toEqual([]);
  });
});
