import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const db = {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    user: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), createMany: vi.fn(), update: vi.fn() },
    revokedSession: { findUnique: vi.fn(), createMany: vi.fn() },
    role: { findUnique: vi.fn() },
    team: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    teamMember: { findUnique: vi.fn(), findMany: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    identityTemplate: { findMany: vi.fn() },
    userServerAccess: { deleteMany: vi.fn() },
    userStorageAccess: { deleteMany: vi.fn(), findMany: vi.fn() },
    userRole: { upsert: vi.fn(), deleteMany: vi.fn() },
    shareLink: { updateMany: vi.fn() },
    snippet: { create: vi.fn(), findMany: vi.fn() },
    commandRequest: { findFirst: vi.fn(), findMany: vi.fn() },
    server: { findMany: vi.fn() },
    aiHostedAction: { findFirst: vi.fn() },
    aiMessage: { findMany: vi.fn() },
    auditLog: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() },
    deploymentRun: { findMany: vi.fn() },
    deploymentRollbackRun: { findMany: vi.fn() },
    ticket: { findMany: vi.fn() },
    storageNode: { findFirst: vi.fn(), findMany: vi.fn() },
    fileEntry: { findFirst: vi.fn() },
    setting: { findMany: vi.fn(), findUnique: vi.fn() },
    apiToken: { create: vi.fn(), updateMany: vi.fn() },
  };
  return {
    db,
    revoked: new Map<string, { sid: string; userId: string; expiresAt: Date }>(),
    publish: vi.fn(),
    getApiSession: vi.fn(),
    session: { current: null as unknown },
    previewImport: vi.fn(),
    executeImport: vi.fn(),
    createCommandRequest: vi.fn(),
    fetchTargetOutputTails: vi.fn(),
    csrfFetch: vi.fn(),
    apiPost: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ prisma: h.db, isUniqueViolation: () => false }));
vi.mock("@/lib/notification/bus", () => ({ getNotificationBus: () => ({ publish: h.publish }) }));
vi.mock("@/lib/auth/api-session", () => ({ getApiSession: h.getApiSession }));
vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: async (request: Request, _options: unknown, handler: (ctx: { session: unknown; body: unknown }) => Promise<Response>) => {
    try {
      const body = await request.clone().json().catch(() => undefined);
      return await handler({ session: h.session.current, body });
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      return new Response(JSON.stringify({ error: (error as Error).message, kind: (error as Error).name }), { status });
    }
  },
}));
vi.mock("@/lib/system/import-service", () => ({ previewImport: h.previewImport, executeImport: h.executeImport }));
vi.mock("@/lib/command/service", () => ({
  createCommandRequest: h.createCommandRequest,
  cancelCommandRequest: vi.fn(),
  listCommandRequestPage: vi.fn(),
}));
vi.mock("@/lib/command/target-output", () => ({ COMMAND_DETAIL_OUTPUT_TAIL_CHARS: 8000, fetchTargetOutputTails: h.fetchTargetOutputTails }));
vi.mock("@/lib/command/visibility", async (original) => ({
  ...(await original<typeof import("@/lib/command/visibility")>()),
  withVisibleCommandLogs: async (rows: unknown[]) => rows,
}));
import { POST as importRoute } from "@/app/api/system/import/route";
import { createSessionToken, revokeSessionToken, verifySessionToken, type SessionPayload } from "@/lib/auth/session";
import { isTurnstileSecretRejected, turnstileConfigRejected } from "@/lib/settings/turnstile-preflight";
import { createTwoFactorRecoveryCodes } from "@/lib/auth/two-factor-recovery";
import { openTwoFactorSecret } from "@/lib/auth/two-factor-secret";
import { canPassSecondFactor, twoFactorSeedUsable, usableRecoveryCodeCount } from "@/lib/auth/two-factor-usability";
import { encrypt } from "@/lib/crypto/service";
import { AuthError, ConflictError, ForbiddenError, ValidationError } from "@/lib/errors";
import type { ExportFile } from "@/lib/system/config-schema";
import { assertImportActor } from "@/lib/system/import-actor";
import { assertImportedTurnstileAccepted, plannedTurnstileSettings } from "@/lib/system/import-executors-config";
import { assertImportHasActiveAdmin, importUsers, projectImportedLogin } from "@/lib/system/import-executors-rbac";
import { isUsableAdministrator } from "@/lib/auth/administrator-usability";
import { previewKeepsUsableAdministrator } from "@/lib/system/import-preview-admins";

type Row = Record<string, unknown>;
type UserRow = {
  id: string; username: string; status: string; mustChangePassword: boolean; passwordHash: string; sessionEpoch: number;
  roles: Array<{ role: { key: string } }>;
  teamMembership: { teamId: string; team: { deletedAt: Date | null }; identityTemplate: { permissions: string[] } } | null;
};

const sql = (strings: TemplateStringsArray) => strings.join("?").replace(/\s+/g, " ").trim();

function customerRow(over: Partial<UserRow> = {}): UserRow {
  return {
    id: "u_1", username: "alice", status: "ACTIVE", mustChangePassword: false, passwordHash: "$2b$10$fixture-hash", sessionEpoch: 0,
    roles: [],
    teamMembership: { teamId: "team_a", team: { deletedAt: null }, identityTemplate: { permissions: ["api-token:manage", "health:read"] } },
    ...over,
  };
}

function adminRow(over: Partial<UserRow> = {}): UserRow {
  return customerRow({ id: "u_admin", username: "admin", roles: [{ role: { key: "admin" } }], teamMembership: null, ...over });
}

/** A sign-in of `row` and the session `verifySessionToken` derives from it, as a route sees it. */
async function signIn(row: UserRow, payload: Partial<SessionPayload> = {}) {
  h.db.user.findUnique.mockResolvedValue(row);
  const cookie = await createSessionToken({
    userId: row.id, username: row.username, roles: row.roles.map(({ role }) => role.key) as SessionPayload["roles"],
    mustChangePassword: row.mustChangePassword, currentTeamId: row.teamMembership?.teamId ?? null, ...payload,
  });
  h.db.$queryRaw.mockImplementation(async (parts: TemplateStringsArray, inputs: string) => {
    if (!sql(parts).includes('AS "roleKeys"')) return [];
    return (JSON.parse(inputs) as [string, string | null, string][]).map(([, selected, sid]) => ({ ...row, roleKeys: row.roles.map(({ role }) => role.key),
      memberTeamId: row.teamMembership?.teamId ?? null, selectedTeamId: selected, identityPermissions: row.teamMembership?.identityTemplate.permissions ?? null, revoked: h.revoked.has(sid) }));
  });
  return { cookie, session: await verifySessionToken(cookie) };
}

/** What another instance (another ENCRYPTION_KEY) stores: lib/crypto's envelope. */
function sealedElsewhere(plaintext: string) {
  const salt = randomBytes(16);
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", scryptSync("another instance's key", salt, 32), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [salt, iv, cipher.getAuthTag(), data].map((part) => part.toString("base64")).join(":");
}

beforeEach(() => {
  vi.resetAllMocks();
  h.revoked.clear();
  h.session.current = null;
  h.db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: unknown) => unknown)(h.db) : Promise.all(arg as unknown[])));
  h.db.$queryRaw.mockResolvedValue([]);
  h.db.revokedSession.findUnique.mockImplementation(async ({ where }: { where: { sid: string } }) => (h.revoked.has(where.sid) ? { sid: where.sid } : null));
  h.db.revokedSession.createMany.mockImplementation(async ({ data }: { data: Array<{ sid: string; userId: string; expiresAt: Date }> }) => {
    let count = 0;
    for (const row of data) {
      if (h.revoked.has(row.sid)) continue;
      h.revoked.set(row.sid, row);
      count += 1;
    }
    return { count };
  });
  h.db.shareLink.updateMany.mockResolvedValue({ count: 0 });
  h.db.auditLog.create.mockResolvedValue({});
  for (const delegate of [h.db.server, h.db.aiMessage, h.db.auditLog, h.db.deploymentRun, h.db.deploymentRollbackRun, h.db.ticket,
    h.db.storageNode, h.db.snippet, h.db.commandRequest, h.db.setting, h.db.team, h.db.userStorageAccess]) {
    delegate.findMany.mockResolvedValue([]);
  }
  h.fetchTargetOutputTails.mockResolvedValue(new Map());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F1 — a revoked administrator cannot commit a global import", () => {
  const lockedActor = (row: UserRow) => [{ status: row.status, passwordHash: row.passwordHash, sessionEpoch: row.sessionEpoch, mustChangePassword: row.mustChangePassword }];
  function actorQuery(rows: Row[]) {
    h.db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => (sql(strings).includes('JOIN "UserRole" ur') ? rows : []));
  }

  it("re-proves the actor under its user row and role locks, then the cookie itself", async () => {
    const row = adminRow();
    const { session } = await signIn(row, { currentTeamId: null });
    actorQuery(lockedActor(row));
    await expect(assertImportActor(h.db as never, session)).resolves.toBeUndefined();
    const lock = h.db.$queryRaw.mock.calls.map(([strings]) => sql(strings)).find((query) => query.includes("FOR UPDATE OF u"));
    expect(lock).toMatch(/r\.key = 'admin'/);
    expect(lock).toMatch(/FOR SHARE OF ur, r/);
    expect(h.db.revokedSession.findUnique).toHaveBeenCalled();
  });

  it.each([
    ["the admin role was revoked", () => [], ForbiddenError],
    ["the account was disabled", (row: UserRow) => lockedActor({ ...row, status: "DISABLED" }), AuthError],
    ["the password was reset", (row: UserRow) => lockedActor({ ...row, passwordHash: "replacement" }), AuthError],
    ["every session was signed out", (row: UserRow) => lockedActor({ ...row, sessionEpoch: 7 }), AuthError],
    ["a password change was forced", (row: UserRow) => lockedActor({ ...row, mustChangePassword: true }), AuthError],
  ] as const)("refuses the import once %s", async (_name, rows, error) => {
    const row = adminRow();
    const { session } = await signIn(row, { currentTeamId: null });
    actorQuery(rows(row));
    await expect(assertImportActor(h.db as never, session)).rejects.toBeInstanceOf(error);
  });

  it("refuses a cookie signed out on its device, or expired, while the import waited", async () => {
    const row = adminRow();
    const { cookie, session } = await signIn(row, { currentTeamId: null });
    actorQuery(lockedActor(row));
    await revokeSessionToken(cookie, row.id);
    await expect(assertImportActor(h.db as never, session)).rejects.toBeInstanceOf(AuthError);

    const other = await signIn(row, { currentTeamId: null });
    actorQuery(lockedActor(row));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 40 * 24 * 60 * 60 * 1000);
    await expect(assertImportActor(h.db as never, other.session)).rejects.toBeInstanceOf(AuthError);
  });

  it("refuses an import without a verified actor at all", async () => {
    await expect(assertImportActor(h.db as never, undefined)).rejects.toBeInstanceOf(ForbiddenError);
    expect(h.db.$queryRaw).not.toHaveBeenCalled();
  });

  it("the route hands its verified session to the executor and answers a rejected actor as such", async () => {
    const actor = { userId: "u_admin", username: "admin", roles: ["admin"], mustChangePassword: false, currentTeamId: null };
    h.session.current = actor;
    const request = () => new Request("http://hub.test/api/system/import", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: false, file: { schemaVersion: 1, sourceDomain: "a", tables: {} } }),
    });
    h.executeImport.mockResolvedValueOnce({ created: 1, updated: 0, skipped: 0, errors: [] });
    expect((await importRoute(request())).status).toBe(200);
    expect(h.executeImport.mock.calls[0]![2]).toBe(actor);

    h.executeImport.mockRejectedValueOnce(new ForbiddenError("platform only"));
    expect((await importRoute(request())).status).toBe(403);
    h.executeImport.mockRejectedValueOnce(new AuthError("signed out"));
    expect((await importRoute(request())).status).toBe(401);
    // Nothing was imported: no import audit was written for either.
    expect(h.db.auditLog.create.mock.calls.filter(([args]) => (args as { data: { action: string } }).data.action === "system.import")).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
const at = new Date("2026-11-28T01:00:00Z");

// ─────────────────────────────────────────────────────────────────────────────
describe("F5 — a restore cannot leave no administrator able to sign in", () => {
  const bcryptHash = "$2b$10$ZAk5O217C6lIUnIMqL4ziOWPuJ5vaN..6E03YQfAsRK6QzDusx6lW";
  const seed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  it("tells a second factor this instance can verify from one sealed under another key", () => {
    const { hashes } = createTwoFactorRecoveryCodes(2);
    expect(twoFactorSeedUsable(encrypt(seed))).toBe(true);
    expect(twoFactorSeedUsable(seed)).toBe(false); // a stored seed in plain text is refused at sign-in
    expect(twoFactorSeedUsable(sealedElsewhere("JBSWY3DPEHPK3PXP"))).toBe(false);
    expect(usableRecoveryCodeCount(hashes)).toBe(2);
    expect(usableRecoveryCodeCount(["v2:" + sealedElsewhere("digest"), "legacy-hmac-fingerprint"])).toBe(0);

    const foreignSeed = sealedElsewhere("JBSWY3DPEHPK3PXP");
    expect(canPassSecondFactor({ twoFactorEnabled: false, twoFactorSecret: null, twoFactorRecoveryCodes: null })).toBe(true);
    expect(canPassSecondFactor({ twoFactorEnabled: true, twoFactorSecret: foreignSeed, twoFactorRecoveryCodes: null })).toBe(false);
    // A readable recovery code still gets through verify-login.
    expect(canPassSecondFactor({ twoFactorEnabled: true, twoFactorSecret: foreignSeed, twoFactorRecoveryCodes: hashes })).toBe(true);
    expect(canPassSecondFactor({ twoFactorEnabled: true, twoFactorSecret: foreignSeed, twoFactorRecoveryCodes: ["legacy-hmac"] })).toBe(false);
  });

  it("rolls the whole import back when the remaining administrators cannot pass their second factor here", async () => {
    const locked = { id: "a1", username: "admin", status: "ACTIVE", passwordHash: bcryptHash, twoFactorEnabled: true, twoFactorSecret: sealedElsewhere(seed), twoFactorRecoveryCodes: null };
    const tx = { $queryRaw: vi.fn(async () => [locked]) };
    await expect(assertImportHasActiveAdmin(tx as never)).rejects.toBeInstanceOf(ConflictError);
    tx.$queryRaw.mockResolvedValueOnce([locked, { ...locked, id: "a2", twoFactorSecret: encrypt(seed) }]);
    await expect(assertImportHasActiveAdmin(tx as never)).resolves.toBeUndefined();
    expect(isUsableAdministrator({ ...locked, twoFactorEnabled: false, twoFactorSecret: null })).toBe(true);
    expect(isUsableAdministrator({ ...locked, twoFactorEnabled: false, status: "PENDING_PASSWORD_RESET" })).toBe(false);
  });

  type ImportedUser = ExportFile["tables"]["users"][number];
  const imported = (over: Partial<ImportedUser> = {}): ImportedUser => ({
    id: "u_admin", username: "admin", displayName: null, passwordHash: bcryptHash, status: "ACTIVE", mustChangePassword: false,
    twoFactorEnabled: true, twoFactorSecret: sealedElsewhere("seed"), twoFactorRecoveryCodes: null, preferences: null, createdAt: at.toISOString(),
    ...over,
  });
  const current = { username: "admin", status: "ACTIVE", mustChangePassword: false, passwordHash: bcryptHash, twoFactorEnabled: true, twoFactorSecret: encrypt(seed), twoFactorRecoveryCodes: ["v2:kept"] };

  it.each([
    ["full restore over the account", imported(), current, "full"],
    ["full restore that disables the factor", imported({ twoFactorEnabled: false, twoFactorSecret: null }), current, "full"],
    ["standard package with the secret stripped", imported({ passwordHash: null, twoFactorSecret: null }), current, "standard"],
    ["standard package supplying only recovery codes", imported({ passwordHash: null, twoFactorSecret: null, twoFactorRecoveryCodes: ["v2:new"] }), current, "standard"],
    ["legacy package replacing the seed", imported({ twoFactorSecret: "PLAINTEXTSEED" }), current, undefined],
    ["new account with a plaintext seed", imported({ twoFactorSecret: "PLAINTEXTSEED", twoFactorRecoveryCodes: ["v2:x"] }), null, "full"],
    ["new account from a standard package", imported({ passwordHash: null, twoFactorSecret: null }), null, "standard"],
  ] as const)("projects exactly what importUsers writes (%s)", async (_name, row, existing, mode) => {
    let written: Row = {};
    const tx = {
      user: {
        findMany: vi.fn(async ({ where }: { where: { id?: { in: string[] }; username?: { in: string[] } } }) =>
          existing && (where.id?.in.includes(row.id) || where.username?.in.includes(row.username)) ? [{ id: row.id, ...existing }] : []),
        createMany: vi.fn(async ({ data }: { data: Row[] }) => { written = data[0]!; return { count: data.length }; }),
        findFirst: vi.fn(async () => null),
        update: vi.fn(async ({ data }: { data: Row }) => { written = data; }),
      },
    };
    await importUsers(tx as never, { users: [row] } as never, { dryRun: false, overwriteExisting: true, importUsers: true, importSettings: false }, { created: 0, updated: 0, skipped: 0 }, mode);
    const nullish = (value: unknown) => (value === undefined || (value && typeof value === "object" && !Array.isArray(value)) ? null : value);
    const after = {
      username: written.username ?? existing?.username,
      status: written.status ?? existing?.status,
      passwordHash: written.passwordHash ?? existing?.passwordHash,
      twoFactorEnabled: written.twoFactorEnabled ?? existing?.twoFactorEnabled,
      twoFactorSecret: "twoFactorSecret" in written ? written.twoFactorSecret : existing?.twoFactorSecret ?? null,
      // Prisma.DbNull is an object marker; a missing value keeps the column (null for a new row).
      twoFactorRecoveryCodes: "twoFactorRecoveryCodes" in written ? nullish(written.twoFactorRecoveryCodes) : existing ? existing.twoFactorRecoveryCodes : null,
    };
    const projected = projectImportedLogin(row, existing, mode);
    const open = (value: unknown) => (typeof value === "string" ? (() => { try { return openTwoFactorSecret(value); } catch { return `sealed:${value}`; } })() : value);
    expect({ ...projected, twoFactorSecret: open(projected.twoFactorSecret) }).toEqual({ ...after, twoFactorSecret: open(after.twoFactorSecret) });
  });

  it("previews the lockout as blocking: the only administrator restored with a seed from another instance", async () => {
    h.db.role.findUnique.mockResolvedValue({ id: "role_admin" });
    h.db.user.findMany.mockResolvedValue([{ id: "u_admin", ...current, twoFactorRecoveryCodes: null, teamMembership: null }]);
    const tables = { users: [imported()], userRoles: [], roles: [], teamMembers: [] } as unknown as ExportFile["tables"];
    const options = { dryRun: true, overwriteExisting: true, importUsers: true, importSettings: false };
    expect(await previewKeepsUsableAdministrator(tables, options, "full", new Set(["u_admin"]))).toBe(false);
    // Not applied (users left out, or not overwritten): the working factor stays.
    expect(await previewKeepsUsableAdministrator(tables, { ...options, importUsers: false }, "full", new Set(["u_admin"]))).toBe(true);
    expect(await previewKeepsUsableAdministrator(tables, options, "full", new Set())).toBe(true);
    // The package's own recovery codes, readable here, keep the account usable.
    const withCodes = { ...tables, users: [imported({ twoFactorRecoveryCodes: createTwoFactorRecoveryCodes(1).hashes })] } as ExportFile["tables"];
    expect(await previewKeepsUsableAdministrator(withCodes, options, "full", new Set(["u_admin"]))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F13 — an import cannot switch on a Turnstile secret Cloudflare rejects", () => {
  function cloudflare(answer: string[] | Error) {
    const fetchMock = vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify({ success: false, "error-codes": answer }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const options = { dryRun: false, overwriteExisting: true, importUsers: false, importSettings: true };

  it("shares the settings page's preflight: only an explicit invalid-secret verdict blocks", async () => {
    cloudflare(["invalid-input-secret"]);
    expect(await isTurnstileSecretRejected(" 0xWRONG ")).toBe(true);
    cloudflare(["invalid-input-response"]);
    expect(await isTurnstileSecretRejected("0xRIGHT")).toBe(false);
    cloudflare(new Error("unreachable"));
    expect(await isTurnstileSecretRejected("0xANY")).toBe(false);
    const unasked = cloudflare(["invalid-input-secret"]);
    expect(await isTurnstileSecretRejected("  ")).toBe(false);
    expect(unasked).not.toHaveBeenCalled();
  });

  it("also checks a staged secret while the site key is absent or the environment override is on", async () => {
    const fetchMock = cloudflare(["invalid-input-secret"]);
    expect(await turnstileConfigRejected({ siteKey: "", secretKey: "0xWRONG" })).toBe(true);
    vi.stubEnv("TURNSTILE_DISABLED", "true");
    expect(await turnstileConfigRejected({ siteKey: "0xSITE", secretKey: "0xWRONG" })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.unstubAllEnvs();
    expect(await turnstileConfigRejected({ siteKey: "0xSITE", secretKey: "0xWRONG" })).toBe(true);
  });

  it("plans the imported keys over the stored ones", async () => {
    h.db.setting.findMany.mockResolvedValue([{ key: "security.turnstileSiteKey", value: "0xSTORED_SITE" }]);
    const secret = { key: "security.turnstileSecretKey", value: encrypt("0xIMPORTED") };
    expect(await plannedTurnstileSettings(h.db as never, [secret], options, "full")).toEqual({ siteKey: "0xSTORED_SITE", secretKey: "0xIMPORTED" });
    expect(await plannedTurnstileSettings(h.db as never, [{ key: "smtp.host", value: "mail" }], options, "full")).toBeNull();
    expect(await plannedTurnstileSettings(h.db as never, [secret], { ...options, importSettings: false }, "full")).toBeNull();
    // An existing key is left alone without overwrite: nothing to ask about.
    expect(await plannedTurnstileSettings(h.db as never, [{ key: "security.turnstileSiteKey", value: "0xNEW" }], { ...options, overwriteExisting: false }, "full")).toBeNull();
  });

  it("fails the import's settings stage with the settings page's own reason", async () => {
    h.db.setting.findMany.mockResolvedValue([{ key: "security.turnstileSiteKey", value: "0xSITE" }]);
    cloudflare(["invalid-input-secret"]);
    const rejected = assertImportedTurnstileAccepted(h.db as never, [{ key: "security.turnstileSecretKey", value: "0xWRONG" }], options, "full");
    await expect(rejected).rejects.toBeInstanceOf(ValidationError);
    await expect(assertImportedTurnstileAccepted(h.db as never, [{ key: "security.turnstileSecretKey", value: "0xWRONG" }], options, "full"))
      .rejects.toMatchObject({ details: { field: "security.turnstileSecretKey", reason: "backend.settings.turnstileSecretRejected" } });
    cloudflare(["invalid-input-response"]);
    await expect(assertImportedTurnstileAccepted(h.db as never, [{ key: "security.turnstileSecretKey", value: "0xRIGHT" }], options, "full")).resolves.toEqual({ siteKey: "0xSITE", secretKey: "0xRIGHT" });
  });
});
