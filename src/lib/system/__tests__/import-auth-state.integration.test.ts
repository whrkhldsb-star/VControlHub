// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { decrypt, isEncrypted } from "@/lib/crypto/service";
import { createSessionToken, verifySessionToken } from "@/lib/auth/session";
import { exportFileSchema } from "../config-schema";
import { createImportAdmin, importActor } from "./import-admin-fixture";
import { executeImport } from "../import-executors";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("imported authentication state", () => {
  const id = `auth-import-fix-${randomUUID()}`;
  const options = { dryRun: false, importUsers: true, overwriteExisting: true, importSettings: false };
  beforeAll(async () => {
    const db = new URL(process.env.DATABASE_URL!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(db.hostname) || !/audit|test|_ci/.test(db.pathname)) throw new Error("Disposable database required");
    await createImportAdmin(`${id}-admin`);
    await prisma.team.create({ data: { id, slug: id, name: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unchanged-hash", status: "ACTIVE", mustChangePassword: false, twoFactorEnabled: true, twoFactorSecret: "old-seed" } });
  });
  afterAll(async () => { await prisma.user.deleteMany({ where: { id: { in: [id, `${id}-admin`] } } }); await prisma.team.deleteMany({ where: { id } }); await prisma.$disconnect(); });
  const file = (enabled: boolean, secret: string | null, mode = "full") => exportFileSchema.parse({ schemaVersion: 1, exportedAt: new Date().toISOString(), sourceDomain: "audit.invalid", exportMode: mode, tables: {
    ...Object.fromEntries(["permissions", "roles", "rolePermissions", "userRoles", "sshKeys", "servers", "storageNodes", "userStorageAccess", "commandTemplates", "quickServices", "playbooks", "alertRules", "settings", "aiProviders", "announcements", "snippets"].map((key) => [key, []])),
    users: [{ id, username: id, displayName: null, passwordHash: mode === "standard" ? null : "unchanged-hash", status: "ACTIVE", mustChangePassword: false, twoFactorEnabled: enabled, twoFactorSecret: secret, twoFactorRecoveryCodes: null, preferences: null, createdAt: new Date().toISOString() }],
  } });
  it("revokes an old session when the imported second factor changes", async () => {
    const cookie = await createSessionToken({ userId: id, username: id, roles: [], mustChangePassword: false, currentTeamId: null });
    const bearer = await prisma.apiToken.create({ data: { createdBy: id, teamId: id, name: "fixture", scopes: ["read"], tokenHash: randomUUID(), tokenPrefix: "fixture", tokenSuffix: "test" } });
    expect((await executeImport(file(true, "new-seed"), options, await importActor(`${id}-admin`))).errors).toEqual([]);
    await expect(verifySessionToken(cookie)).rejects.toThrow();
    const stored = (await prisma.user.findUniqueOrThrow({ where: { id } })).twoFactorSecret!;
    expect(isEncrypted(stored)).toBe(true);
    expect(decrypt(stored)).toBe("new-seed");
    expect((await prisma.apiToken.findUniqueOrThrow({ where: { id: bearer.id } })).revokedAt).toBeInstanceOf(Date);
  });
  it("restores an explicitly disabled factor in a full package", async () => {
    expect((await executeImport(file(false, null), options, await importActor(`${id}-admin`))).errors).toEqual([]);
    expect(await prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null, twoFactorRecoveryCodes: null });
  });
  it("retires the previous recovery set when a legacy package replaces the seed without recovery codes", async () => {
    await prisma.user.update({ where: { id }, data: { twoFactorEnabled: true, twoFactorSecret: "previous", twoFactorRecoveryCodes: ["previous-code-hash"] } });
    const snapshot = file(true, "JBSWY3DPEHPK3PXP");
    delete snapshot.exportMode;
    delete snapshot.tables.users[0]!.twoFactorRecoveryCodes;
    expect((await executeImport(snapshot, options, await importActor(`${id}-admin`))).errors).toEqual([]);
    const saved = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(decrypt(saved.twoFactorSecret!)).toBe("JBSWY3DPEHPK3PXP");
    expect(saved.twoFactorRecoveryCodes).toBeNull();
  });
  it.each([null, ""])("preserves the target factor when the standard package strips its secret (%j)", async redacted => {
    await prisma.user.update({ where: { id }, data: { twoFactorEnabled: true, twoFactorSecret: "keep-seed", twoFactorRecoveryCodes: ["keep-code"] } });
    const snapshot = file(false, redacted, "standard");
    snapshot.tables.users[0]!.twoFactorRecoveryCodes = redacted;
    expect((await executeImport(snapshot, options, await importActor(`${id}-admin`))).errors).toEqual([]);
    expect(await prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ twoFactorEnabled: true, twoFactorSecret: "keep-seed", twoFactorRecoveryCodes: ["keep-code"] });
  });
});
