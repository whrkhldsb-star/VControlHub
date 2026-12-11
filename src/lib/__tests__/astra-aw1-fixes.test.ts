import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { Prisma } from "@prisma/client";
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
vi.mock("@/lib/auth/session", async original => ({ ...await original<typeof import("@/lib/auth/session")>(), revokeSessionToken: io.revoke }));
vi.mock("@/lib/ws/session-signout", () => ({ publishSessionSignout: io.publish }));
vi.mock("@/lib/audit/service", async original => ({ ...await original<typeof import("@/lib/audit/service")>(), auditUserAction: io.audit, auditSystemAction: io.audit }));
vi.mock("@/lib/auth/turnstile", () => ({ checkTurnstileSecret: io.checkSecret }));
vi.mock("@/lib/runtime-settings/service", async original => ({ ...await original<typeof import("@/lib/runtime-settings/service")>(),
  getRuntimeSettingNumbers: () => ({ "security.loginLockoutClientFailures": 5, "security.loginLockoutAccountFailures": 25, "security.loginLockoutMinutes": 15 }),
  getRuntimeSettingNumber: async () => 2592000,
}));

import { POST as signOut } from "@/app/api/auth/signout/route";
import { POST as createUser } from "@/app/api/users/route";
import { POST as verifyLogin } from "@/app/api/auth/2fa/verify-login/route";
import { POST as disable } from "@/app/api/auth/2fa/disable/route";
import { POST as regenerate } from "@/app/api/auth/2fa/recovery-codes/route";
import AccountSecurityPage from "@/app/account/security/page";
import { UserPermissionPanel } from "@/app/users/user-permission-panel";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { requireApiSession } from "@/lib/auth/api-session";
import { requireSession } from "@/lib/auth/require-session";
import { consumeSessionRecoveryGrace, createPending2faToken, createSessionToken, getPending2faCookieName, getSessionCookieName, revokePending2faToken,
  sessionRecoveryGraceExpiresAt, verifySessionToken, type SessionPayload } from "@/lib/auth/session";
import { changeTwoFactorWithProof } from "@/lib/auth/two-factor-settings";
import { createTwoFactorRecoveryCodes } from "@/lib/auth/two-factor-recovery";
import { decrypt, encrypt } from "@/lib/crypto/service";
import { AuthError, ConflictError } from "@/lib/errors";
import { clearLoginFailureAsync, isAccountLockedAsync, recordLoginFailureAsync, reserveLoginAttemptAsync, settleLoginAttemptAsync } from "@/lib/rate-limit";
import { getRateLimitStore } from "@/lib/rate-limit-store";
import { exportFileSchema, type ExportFile } from "@/lib/system/config-schema";
import { exportStorageNodes } from "@/lib/system/export-collectors";
import { executeImport, alignStorageNodeCustomer, assertImportHasActiveAdmin, importAiProviders, type Tx } from "@/lib/system/import-executors";
import { previewKeepsUsableAdministrator } from "@/lib/system/import-preview-admins";

const password = "Correct-Horse-2026!";
const hash = "$2b$10$ZAk5O217C6lIUnIMqL4ziOWPuJ5vaN..6E03YQfAsRK6QzDusx6lW";
const seed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
let clientNumber = 0;
const options = { dryRun: false, overwriteExisting: true, importUsers: true, importSettings: true };
const counts = () => ({ created: 0, updated: 0, skipped: 0 });
function snapshot(tables: Partial<ExportFile["tables"]> = {}) {
  return exportFileSchema.parse({ schemaVersion: 1, sourceDomain: "fixture", exportedAt: new Date().toISOString(), exportMode: "full",
    tables: { ...Object.fromEntries(Object.keys(exportFileSchema.shape.tables.shape).map(key => [key, []])), ...tables } });
}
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

describe("S1-P1-1: permission edits on inactive memberships", () => {
  it.each([false, true])("omits an untouched account, requiring an explicit customer and template (archived=%s)", async archived => {
    const patches: Record<string, unknown>[] = [];
    const view = { version: "v1", user: { id: "user", username: "alice", accountType: "customer", displayName: null,
      teamId: null, identityTemplateId: null, effectivePermissions: [], serverAccess: [], storageAccess: [],
      inactiveMembership: archived ? { kind: "archived", teamId: "old", name: "Former", identityTemplateId: "old-template" } : { kind: "unassigned" } },
      customers: [{ id: "new", name: "First live customer" }], identityTemplates: [{ id: "viewer", name: "First template", permissions: [], isBuiltin: false }],
      servers: [], storageNodes: [], nextCursor: { servers: null, storageNodes: null, identityTemplates: null } };
    io.csrf.mockImplementation(async (_url, init?: RequestInit) => {
      if (init?.method !== "PATCH") return view;
      patches.push(JSON.parse(String(init.body))); return { version: "v2" };
    });
    renderWithI18n(createElement(UserPermissionPanel, { userId: "user", username: "alice", onClose: vi.fn(), onSaved: vi.fn() }), { locale: "en" });
    const customer = await screen.findByRole("combobox", { name: "Customer" });
    const template = screen.getByRole("combobox", { name: "Identity template" });
    expect(customer).toHaveDisplayValue(archived ? "Former (deleted)" : "No customer");
    expect(template).toBeDisabled();
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    await waitFor(() => expect(patches).toEqual([{ userId: "user", version: "v1" }]));
    fireEvent.change(customer, { target: { value: "new" } });
    expect(save).toBeDisabled();
    expect(template).toHaveValue("");
    fireEvent.change(template, { target: { value: "viewer" } }); fireEvent.click(save);
    await waitFor(() => expect(patches[1]).toMatchObject({ account: { type: "customer", teamId: "new", identityTemplateId: "viewer" } }));
  });
});

describe("S1-P1-2: the preview and final transaction require the same usable administrator", () => {
  it("rejects unreachable names and malformed credentials and accepts supported login materials", async () => {
    const current = account();
    io.db.user.findMany.mockResolvedValue([current]);
    const base = { ...current, mustChangePassword: false, displayName: null, preferences: null, createdAt: new Date().toISOString(), twoFactorSecret: encrypt(seed) };
    for (const [allowed, patch] of [
      [false, { username: "x" }], [false, { username: " admin " }], [false, { username: "a".repeat(41) }],
      [false, { passwordHash: "DISABLED_IMPORT_RESET" }], [false, { passwordHash: "vch-bcrypt-sha256-v1:$2b$12$truncated" }],
      [false, { passwordHash: hash.replace("$10$", "$03$") }], [false, { passwordHash: hash.slice(0, -1) + "/" }],
      [false, { twoFactorSecret: encrypt("TOO-SHORT"), twoFactorRecoveryCodes: ["v2:" + encrypt("A".repeat(42) + "!"), "legacy-hmac"] }],
      [true, { twoFactorSecret: encrypt("not-a-seed"), twoFactorRecoveryCodes: createTwoFactorRecoveryCodes(1).hashes }],
      [true, { passwordHash: "vch-bcrypt-sha256-v1:" + hash, twoFactorSecret: seed }], [true, { passwordHash: hash.replace("$2b$", "$2a$") }],
    ] as const) {
      const row = { ...base, ...patch };
      const file = snapshot({ users: [row] });
      expect(await previewKeepsUsableAdministrator(file.tables, options, "full", new Set([row.id]))).toBe(allowed);
      const check = assertImportHasActiveAdmin({ $queryRaw: async () => [row] } as unknown as Tx);
      if (allowed) await expect(check).resolves.toBeUndefined(); else await expect(check).rejects.toBeInstanceOf(ConflictError);
    }
  });
});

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

describe("S1-P2-4: recheck the sign-in after hashing and on every creation attempt", () => {
  it.each(["signed-out", "expired", "retry"])("does not commit an admin for an actor whose sign-in ended (%s)", async mode => {
    const row = account(); io.db.user.findUnique.mockResolvedValue(row);
    io.jar.set(getSessionCookieName(), await createSessionToken(payload(row), { ttlSeconds: 60 }));
    const tx = { $queryRaw: vi.fn().mockResolvedValue([row]), revokedSession: { findUnique: vi.fn() },
      user: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "new" }) }, role: io.db.role };
    let checks = 0;
    io.db.$transaction.mockImplementation(async run => {
      if (mode === "expired") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      tx.revokedSession.findUnique.mockResolvedValue(mode === "signed-out" || checks ? { sid: "revoked" } : null);
      checks++;
      const result = await run(tx);
      if (mode === "retry" && checks === 1) throw new Prisma.PrismaClientKnownRequestError("serialization", { code: "P2034", clientVersion: "test" });
      return result;
    });
    const res = await createUser(post("/api/users", { username: "new-admin", password, account: { type: "admin" } }));
    expect(res.status).toBe(401);
    expect(checks).toBe(mode === "retry" ? 2 : 1);
    expect(tx.user.create).toHaveBeenCalledTimes(mode === "retry" ? 1 : 0); // only the rolled-back first attempt
    if (mode !== "expired") expect(tx.$queryRaw).toHaveBeenCalledBefore(tx.revokedSession.findUnique);
    expect(io.audit).not.toHaveBeenCalled();
  });
});

describe("S1-P2-5: independent login budgets", () => {
  it("does not let a submitted username address a client or reservation bucket", async () => {
    const name = "aw1-login", ip = "192.0.2.71";
    for (let i = 0; i < 5; i++) await recordLoginFailureAsync(name, ip);
    expect(await isAccountLockedAsync(name + "@" + ip, "192.0.2.72")).toMatchObject({ locked: false });
    const held = await reserveLoginAttemptAsync(name, "192.0.2.72");
    if (!held.reserved) throw new Error("Expected a free slot on the second client");
    for (const other of ["login-attempt:" + name, held.reservation.accountKey, held.reservation.clientKey]) {
      await recordLoginFailureAsync(other, ip); await clearLoginFailureAsync(other, ip);
    }
    const store = getRateLimitStore();
    expect(await store.settleChallenge(held.reservation.accountKey, held.reservation.ticket, true, 60_000, 1)).toBe(true);
    await settleLoginAttemptAsync(held.reservation, false);
    await clearLoginFailureAsync(name, ip); await clearLoginFailureAsync(name, "192.0.2.72");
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

describe("S1-P2-8: an import validates the pair it will actually activate", () => {
  it("rechecks the effective staged secret under the settings lock on a serialization retry", async () => {
    const row = account(); io.db.user.findUnique.mockResolvedValue(row);
    const actor = await verifySessionToken(await createSessionToken(payload(row)));
    const secretKey = "security.turnstileSecretKey", siteKey = "security.turnstileSiteKey";
    const settings = (value: string) => [{ key: secretKey, value: encrypt(value) }];
    io.db.setting.findMany.mockResolvedValue(settings("first"));
    io.checkSecret.mockImplementation(async (value: string) => value === "second" ? "invalid-secret" : null);
    const attempts: Array<{ lock: ReturnType<typeof vi.fn>; read: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> }> = [];
    io.db.$transaction.mockImplementation(async run => {
      const first = attempts.length === 0, read = vi.fn().mockResolvedValue(settings(first ? "first" : "second"));
      const lock = vi.fn(), write = vi.fn().mockResolvedValue({ count: 1 }); attempts.push({ lock, read, write });
      const result = await run({ $executeRaw: lock, $queryRaw: vi.fn().mockResolvedValue([row]), revokedSession: io.db.revokedSession,
        setting: { findMany: read, createMany: write }, approvalPolicyOverride: {}, user: io.db.user });
      if (first) throw Object.assign(new Error("retry"), { code: "P2034" });
      return result;
    });
    const result = await executeImport(snapshot({ settings: [{ key: siteKey, value: "site" }] }), options, actor);
    expect(result).toMatchObject({ rolledBack: true, created: 0, errors: ["IMPORT_FAILED.settings"] });
    expect(attempts).toHaveLength(2);
    for (const { lock, read } of attempts) {
      expect(lock.mock.calls[0]![0].join("")).toMatch(/LOCK TABLE settings/);
      expect(lock).toHaveBeenCalledBefore(read);
    }
    expect(io.checkSecret.mock.calls.flat()).toEqual(["first", "second"]);
    expect(attempts[0]!.write).toHaveBeenCalledOnce(); expect(attempts[1]!.write).not.toHaveBeenCalled();
  });
});

describe("S1-P2-9: generated customer roots survive a move between installations", () => {
  it("round-trips a nonstandard source root, retaining an explicitly configured LOCAL path on the same customer", async () => {
    const teamId = "customer", base = { teamId, name: "disk", driver: "LOCAL", isDefault: true, directAccessMode: "PROXY", publicBaseUrl: null,
      directAccessExpiresSeconds: 60, host: null, port: null, username: null, serverId: null, healthStatus: "UNKNOWN", createdAt: new Date() };
    vi.stubEnv("STORAGE_ROOT", "D:\\source-data");
    const nodes = [{ ...base, id: "default", basePath: "D:/source-data/teams/customer" }, { ...base, id: "custom", basePath: "/manual/teams/customer" }];
    const exported = await exportStorageNodes("full", "global", null, { storageNode: { findMany: async () => nodes } } as never);
    const [generated, custom] = snapshot({ storageNodes: exported }).tables.storageNodes;
    expect(generated?.generatedCustomerRoot).toBe(true); expect(custom).not.toHaveProperty("generatedCustomerRoot");
    vi.stubEnv("STORAGE_ROOT", "/destination");
    expect(alignStorageNodeCustomer(generated!, teamId).basePath).toBe("/destination/teams/customer");
    expect(alignStorageNodeCustomer({ ...generated!, generatedCustomerRoot: undefined, basePath: "storage/teams/customer" }, teamId).basePath).toBe("/destination/teams/customer");
    expect(alignStorageNodeCustomer(custom!, teamId).basePath).toBe(nodes[1]!.basePath);
    expect(() => alignStorageNodeCustomer(custom!, "different")).toThrow();
  });
});

describe("S1-P2-10: imported provider credentials are encrypted at the persistence boundary", () => {
  it.each([false, true])("seals plaintext once and preserves ciphertext and removal (update=%s)", async update => {
    const row = { id: "ai", name: "fixture", createdBy: "owner", type: "OPENAI", baseUrl: "https://ai.example/v1", apiKey: encrypt("previous"),
      defaultModel: "chat", availableModels: "[]", enabled: true, isDefault: false, settings: {}, createdAt: new Date().toISOString() };
    const write = vi.fn(), tx = { aiProvider: { findMany: vi.fn().mockResolvedValue(update ? [row] : []), create: write, update: write },
      user: { findMany: async () => [{ id: row.createdBy }] } };
    const sealed = encrypt("existing key");
    for (const key of ["plain:key:with:colons", "plain:legacy:shape", sealed, null, ""]) {
      const baseUrl = key === "plain:legacy:shape" ? "https://other.example/v2" : row.baseUrl;
      await importAiProviders(tx as unknown as Tx, snapshot({ aiProviders: [{ ...row, baseUrl, apiKey: key }] }).tables, options, counts(), "full");
      const saved = write.mock.lastCall![0].data;
      if (!key) expect(saved).toMatchObject({ apiKey: "", enabled: false });
      else if (key === sealed) expect(saved.apiKey).toBe(sealed);
      else { expect(saved.apiKey).not.toBe(key); expect(decrypt(saved.apiKey)).toBe(key); }
    }
  });
});
