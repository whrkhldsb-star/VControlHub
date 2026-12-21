import { randomUUID } from "node:crypto";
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
vi.mock("@/lib/auth/session", async original => ({ ...await original<typeof import("@/lib/auth/session")>(), revokeSessionToken: io.revoke }));
vi.mock("@/lib/ws/session-signout", () => ({ publishSessionSignout: io.publish }));
vi.mock("@/lib/auth/audit-log", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/audit-log")>(), auditUserAction: io.audit, auditSystemAction: io.audit }));
vi.mock("@/lib/settings/turnstile-client", () => ({ checkTurnstileSecret: io.checkSecret }));
vi.mock("@/lib/settings/runtime", async original => ({ ...await original<typeof import("@/lib/settings/runtime")>(),
  getRuntimeSettingNumbers: () => ({ "security.loginLockoutClientFailures": 5, "security.loginLockoutAccountFailures": 25, "security.loginLockoutMinutes": 15 }),
  getRuntimeSettingNumber: async () => 2592000,
}));
import { createSessionToken, verifySessionToken, type SessionPayload } from "@/lib/auth/session";
import { createTwoFactorRecoveryCodes } from "@/lib/auth/two-factor-recovery";
import { decrypt, encrypt } from "@/lib/crypto/service";
import { ConflictError } from "@/lib/errors";
import { exportFileSchema, type ExportFile } from "@/lib/system/config-schema";
import { exportStorageNodes } from "@/lib/system/export-collectors";
import { executeImport, alignStorageNodeCustomer, assertImportHasActiveAdmin, importAiProviders, type Tx } from "@/lib/system/import-executors";
import { previewKeepsUsableAdministrator } from "@/lib/system/import-preview-admins";
const hash = "$2b$10$ZAk5O217C6lIUnIMqL4ziOWPuJ5vaN..6E03YQfAsRK6QzDusx6lW";
const seed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const options = { dryRun: false, overwriteExisting: true, importUsers: true, importSettings: true };
const counts = () => ({ created: 0, updated: 0, skipped: 0 });
function snapshot(tables: Partial<ExportFile["tables"]> = {}) {
  return exportFileSchema.parse({ schemaVersion: 1, sourceDomain: "fixture", exportedAt: new Date().toISOString(), exportMode: "full",
    tables: { ...Object.fromEntries(Object.keys(exportFileSchema.shape.tables.shape).map(key => [key, []])), ...tables } });
}
function account(mustChangePassword = false) {
  return { id: randomUUID(), username: "operator", status: "ACTIVE", passwordHash: hash, sessionEpoch: 4, mustChangePassword,
    currentTeamId: null, teamMembership: null, roles: [{ role: { key: "admin" } }], twoFactorEnabled: true, twoFactorSecret: encrypt(seed), twoFactorRecoveryCodes: [] as string[] };
}
function payload(row: ReturnType<typeof account>): SessionPayload {
  return { userId: row.id, username: row.username, mustChangePassword: row.mustChangePassword, roles: ["admin"], currentTeamId: null };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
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
      [true, { passwordHash: "vch-bcrypt-sha256-v1:" + hash, twoFactorSecret: encrypt(seed) }], [true, { passwordHash: hash.replace("$2b$", "$2a$") }],
    ] as const) {
      const row = { ...base, ...patch };
      const file = snapshot({ users: [row] });
      expect(await previewKeepsUsableAdministrator(file.tables, options, "full", new Set([row.id]))).toBe(allowed);
      const check = assertImportHasActiveAdmin({ $queryRaw: async () => [row] } as unknown as Tx);
      if (allowed) await expect(check).resolves.toBeUndefined(); else await expect(check).rejects.toBeInstanceOf(ConflictError);
    }
  });
});

describe("S1-P2-8: an import validates the pair it will actually activate", () => {
  it("rolls back a serialization retry before rechecking a concurrently replaced secret", async () => {
    const row = account(); io.db.user.findUnique.mockResolvedValue(row);
    const actor = await verifySessionToken(await createSessionToken(payload(row)));
    const secretKey = "security.turnstileSecretKey", siteKey = "security.turnstileSiteKey";
    const settings = (value: string) => [{ key: secretKey, value: encrypt(value) }];
    io.db.setting.findMany.mockResolvedValue(settings("first"));
    let inTransaction = false;
    const checks: Array<{ value: string; inTransaction: boolean }> = [];
    io.checkSecret.mockImplementation(async (value: string) => {
      checks.push({ value, inTransaction });
      return value === "second" ? "invalid-secret" : null;
    });
    const attempts: Array<{ lock: ReturnType<typeof vi.fn>; read: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> }> = [];
    io.db.$transaction.mockImplementation(async run => {
      const first = attempts.length === 0, read = vi.fn().mockResolvedValue(settings(first ? "first" : "second"));
      const lock = vi.fn(), write = vi.fn().mockResolvedValue({ count: 1 }); attempts.push({ lock, read, write });
      inTransaction = true;
      try {
        const result = await run({ $executeRaw: lock, $queryRaw: vi.fn().mockResolvedValue([row]), revokedSession: io.db.revokedSession,
          setting: { findMany: read, createMany: write }, approvalPolicyOverride: {}, user: io.db.user });
        if (first) throw Object.assign(new Error("retry"), { code: "P2034" });
        return result;
      } finally {
        inTransaction = false;
      }
    });
    const result = await executeImport(snapshot({ settings: [{ key: siteKey, value: "site" }] }), options, actor);
    expect(result).toMatchObject({ rolledBack: true, created: 0, errors: ["IMPORT_FAILED.settings"] });
    expect(attempts).toHaveLength(2);
    for (const { lock, read } of attempts) {
      expect(lock.mock.calls[0]![0].join("")).toMatch(/LOCK TABLE settings/);
      expect(lock).toHaveBeenCalledBefore(read);
    }
    expect(checks).toEqual([{ value: "first", inTransaction: false }, { value: "second", inTransaction: false }]);
    expect(attempts[0]!.write).toHaveBeenCalledOnce(); expect(attempts[1]!.write).not.toHaveBeenCalled();
  });
});

describe("S1-P2-9: generated customer roots survive a move between installations", () => {
  it("round-trips a nonstandard source root, retaining an explicitly configured LOCAL path on the same customer", async () => {
    const teamId = "customer", base = { teamId, name: "disk", driver: "LOCAL", isDefault: true, directAccessMode: "PROXY", publicBaseUrl: null,
      directAccessExpiresSeconds: 60, host: null, port: null, username: null, serverId: null, healthStatus: "UNKNOWN", createdAt: new Date() };
    vi.stubEnv("STORAGE_ROOT", "D:\\source-data");
    const nodes = [
      { ...base, id: "default", basePath: "D:/source-data/teams/customer" },
      { ...base, id: "custom", basePath: "/manual/teams/customer" },
      { ...base, id: "remote", driver: "SFTP", basePath: "D:/source-data/teams/customer" },
    ];
    const exported = await exportStorageNodes("full", "global", null, { storageNode: { findMany: async () => nodes } } as never);
    const [generated, custom, remote] = snapshot({ storageNodes: exported }).tables.storageNodes;
    expect(generated?.generatedCustomerRoot).toBe(true); expect(custom).not.toHaveProperty("generatedCustomerRoot");
    expect(remote).not.toHaveProperty("generatedCustomerRoot");
    vi.stubEnv("STORAGE_ROOT", "/destination");
    expect(alignStorageNodeCustomer(generated!, teamId).basePath).toBe("/destination/teams/customer");
    expect(alignStorageNodeCustomer({ ...generated!, generatedCustomerRoot: undefined, basePath: "storage/teams/customer" }, teamId).basePath).toBe("/destination/teams/customer");
    expect(alignStorageNodeCustomer(custom!, teamId).basePath).toBe(nodes[1]!.basePath);
    expect(() => alignStorageNodeCustomer(custom!, "different")).toThrow();
    expect(alignStorageNodeCustomer(remote!, "different")).toMatchObject({ teamId: "different", basePath: nodes[2]!.basePath });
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
