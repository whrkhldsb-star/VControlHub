/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";
import { AuthError, ForbiddenError } from "@/lib/errors";
import type { ExportFile, ImportOptions } from "@/lib/system/config-schema";

/**
 * `executeImport` writes the global RBAC catalog and infrastructure tables from
 * an uploaded file in one transaction. Two things are load-bearing:
 *
 *   - the fixed dependency order (a RolePermission cannot precede its Role, a
 *     UserStorageAccess cannot precede its StorageNode)
 *   - the reported counts must describe what is actually in the database. On
 *     rollback everything is gone, so surfacing the in-transaction totals would
 *     tell the operator "created 240 rows" over an unchanged database.
 */

const ORDER: string[] = [];

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(), lock: vi.fn(), assertAdmin: vi.fn(), assertActor: vi.fn(), turnstile: vi.fn(),
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ lockForTransaction: mocks.lock }));

vi.mock("@/lib/db", () => ({ prisma: { $transaction: mocks.transaction } }));

function recorder(name: string) {
  return vi.fn(async (_tx: unknown, _t: unknown, _o: unknown, counts: { created: number }) => {
    ORDER.push(name);
    counts.created += 1;
  });
}

const executors = {
  importPermissions: recorder("permissions"),
  importRoles: recorder("roles"),
  importRolePermissions: recorder("rolePermissions"),
  importUsers: recorder("users"),
  importUserRoles: recorder("userRoles"),
  importSshKeys: recorder("sshKeys"),
  importServers: recorder("servers"),
  importStorageNodes: recorder("storageNodes"),
  importUserStorageAccess: recorder("userStorageAccess"),
  importCommandTemplates: recorder("commandTemplates"),
  importQuickServices: recorder("quickServices"),
  importPlaybooks: recorder("playbooks"),
  importAlertRules: recorder("alertRules"),
  importSettings: vi.fn(async (...args: Parameters<ReturnType<typeof recorder>>) => { await recorder("settings")(...args); return []; }),
  importApprovalPolicyOverrides: recorder("approvalPolicyOverrides"),
  importAiProviders: recorder("aiProviders"),
  importAnnouncements: recorder("announcements"),
  importSnippets: recorder("snippets"),
  importTeams: recorder("teams"),
  importIdentityTemplates: recorder("identityTemplates"),
  importTeamMembers: recorder("teamMembers"),
  importUserServerAccess: recorder("userServerAccess"),
};

vi.mock("../import-executors-rbac", () => ({
  assertImportHasActiveAdmin: mocks.assertAdmin,
  importPermissions: executors.importPermissions,
  importRoles: executors.importRoles,
  importRolePermissions: executors.importRolePermissions,
  importUsers: executors.importUsers,
  importUserRoles: executors.importUserRoles,
}));
vi.mock("../import-executors-infrastructure", () => ({
  importSshKeys: executors.importSshKeys,
  importServers: executors.importServers,
  importStorageNodes: executors.importStorageNodes,
  importUserStorageAccess: executors.importUserStorageAccess,
}));
vi.mock("../import-executors-automation", () => ({
  importCommandTemplates: executors.importCommandTemplates,
  importQuickServices: executors.importQuickServices,
  importPlaybooks: executors.importPlaybooks,
  importAlertRules: executors.importAlertRules,
}));
vi.mock("../import-executors-config", () => ({
  assertImportedTurnstileAccepted: mocks.turnstile,
  importSettings: executors.importSettings,
  importApprovalPolicyOverrides: executors.importApprovalPolicyOverrides,
  importAiProviders: executors.importAiProviders,
  importAnnouncements: executors.importAnnouncements,
  importSnippets: executors.importSnippets,
}));
vi.mock("../import-executors-tenancy", () => ({
  importTeams: executors.importTeams,
  importIdentityTemplates: executors.importIdentityTemplates,
  importTeamMembers: executors.importTeamMembers,
  importUserServerAccess: executors.importUserServerAccess,
}));
// Id alignment and the missing-customer check have their own tests.
vi.mock("../import-id-alignment", () => ({
  alignImportIds: vi.fn(async (_tx: unknown, tables: unknown) => tables),
  findMissingTeamIds: vi.fn(async () => []),
}));
vi.mock("../import-executors-helpers", () => ({}));
// The administrator running the import is proved again inside every attempt.
vi.mock("../import-actor", () => ({ assertImportActor: mocks.assertActor }));

const { executeImport } = await import("../import-executors");

const FILE = { schemaVersion: 1, exportedAt: new Date().toISOString(), sourceDomain: "fixture", tables: Object.fromEntries(
  Object.keys(executors).map((name) => [name[6]!.toLowerCase() + name.slice(7), []])) } as unknown as ExportFile;
const OPTIONS = {
  dryRun: false,
  overwriteExisting: true,
  importUsers: true,
  importSettings: true,
} satisfies ImportOptions;
const ACTOR = { userId: "u_admin", username: "admin", roles: ["admin"], mustChangePassword: false, currentTeamId: null } satisfies SessionPayload;

describe("executeImport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ORDER.length = 0;
    mocks.lock.mockImplementation(() => { ORDER.push("admin-lock"); });
    mocks.assertAdmin.mockImplementation(() => { ORDER.push("active-admin-check"); });
    mocks.assertActor.mockImplementation(() => { ORDER.push("actor-check"); });
    mocks.turnstile.mockResolvedValue(undefined);
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => fn({}));
  });

  it("runs every table exactly once, in dependency order", async () => {
    await executeImport(FILE, OPTIONS, ACTOR);

    expect(mocks.lock).toHaveBeenCalledWith(expect.anything(), "user-admin-invariant", "global");
    expect(ORDER).toEqual([
      "admin-lock",
      "actor-check",
      "permissions",
      "roles",
      "rolePermissions",
      "teams",
      "identityTemplates",
      "users",
      "userRoles",
      "teamMembers",
      "sshKeys",
      "servers",
      "userServerAccess",
      "storageNodes",
      "userStorageAccess",
      "commandTemplates",
      "quickServices",
      "playbooks",
      "alertRules",
      "settings",
      "approvalPolicyOverrides",
      "aiProviders",
      "announcements",
      "snippets",
      "active-admin-check",
    ]);
  });

  it("reports the accumulated counts and no rollback flag on success", async () => {
    const result = await executeImport(FILE, OPTIONS, ACTOR);

    expect(result).toEqual({ created: 22, updated: 0, skipped: 0, settingsWritten: 0, errors: [] });
    expect(result).not.toHaveProperty("rolledBack");
  });

  it("gives the transaction a window wide enough for a large multi-table import", async () => {
    await executeImport(FILE, OPTIONS, ACTOR);

    // Prisma's 5s interactive default surfaces as P2028 halfway through a real
    // bundle, which then rolls back everything.
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 120_000,
      maxWait: 20_000,
      isolationLevel: "Serializable",
    });
  });

  it("rolls back the import if the final administrator check fails", async () => {
    mocks.assertAdmin.mockRejectedValueOnce(new Error("last active admin"));
    const result = await executeImport(FILE, OPTIONS, ACTOR);
    expect(result).toMatchObject({ created: 0, updated: 0, rolledBack: true, errors: ["IMPORT_FAILED.users"] });
    expect(mocks.assertAdmin).toHaveBeenCalledWith(mocks.lock.mock.calls[0]?.[0]);
    expect(ORDER.at(-1)).toBe("snippets");
  });

  it("zeroes created/updated when the transaction rolls back", async () => {
    mocks.transaction.mockRejectedValue(new Error("P2028 transaction closed"));

    const result = await executeImport(FILE, OPTIONS, ACTOR);

    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
    expect(result.rolledBack).toBe(true);
    expect(result.errors).toEqual(["IMPORT_FAILED.transaction"]);
    // This fixture has no input rows.
    expect(result.skipped).toBe(0);
  });

  it("redacts non-Error rejections", async () => {
    mocks.transaction.mockRejectedValue("db gone");

    const result = await executeImport(FILE, OPTIONS, ACTOR);

    expect(result.errors[0]).toBe("IMPORT_FAILED.transaction");
  });

  it("does not resolve successfully with a half-applied count when one table throws", async () => {
    // The executors run inside the callback, so a mid-way throw must propagate to
    // $transaction and come back as a rollback — not as "created: 3".
    executors.importUsers.mockRejectedValueOnce(new Error("bad row"));
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
      await fn({});
    });

    const result = await executeImport(FILE, OPTIONS, ACTOR);

    expect(result.rolledBack).toBe(true);
    expect(result.created).toBe(0);
    expect(result.errors[0]).toBe("IMPORT_FAILED.users");
    // Later tables must not have run.
    expect(ORDER).not.toContain("snippets");
  });

  it("proves the acting administrator again on every attempt, before any row, with the session it was given", async () => {
    let attempt = 0;
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      attempt += 1;
      const result = await fn({ attempt });
      // The first snapshot lost a serialization race: Prisma reports it, the import retries.
      if (attempt === 1) throw Object.assign(new Error("serialize"), { code: "P2034" });
      return result;
    });

    const result = await executeImport(FILE, OPTIONS, ACTOR);

    expect(result.errors).toEqual([]);
    expect(mocks.assertActor).toHaveBeenCalledTimes(2);
    expect(mocks.assertActor).toHaveBeenNthCalledWith(1, { attempt: 1 }, ACTOR);
    expect(mocks.assertActor).toHaveBeenNthCalledWith(2, { attempt: 2 }, ACTOR);
    // Each attempt: the admin lock, then the actor, then the tables.
    expect(ORDER.filter((step) => step === "actor-check")).toHaveLength(2);
    expect(ORDER.indexOf("actor-check")).toBe(ORDER.indexOf("admin-lock") + 1);
  });

  it("also retries an adapter-wrapped serialization failure from a raw row lock", async () => {
    let attempt = 0;
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      attempt += 1;
      if (attempt === 1) {
        throw Object.assign(new Error("could not serialize"), { code: "P2010", meta: { driverAdapterError: { cause: { originalCode: "40001" } } } });
      }
      return fn({});
    });
    expect((await executeImport(FILE, OPTIONS, ACTOR)).errors).toEqual([]);
    expect(attempt).toBe(2);
  });

  it("answers a demoted or signed-out administrator as such, without writing a table", async () => {
    let attempt = 0;
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      attempt += 1;
      if (attempt === 1) throw Object.assign(new Error("serialize"), { code: "P2034" });
      return fn({});
    });
    // The role was revoked while the first attempt waited.
    mocks.assertActor.mockRejectedValueOnce(new ForbiddenError("platform only"));

    await expect(executeImport(FILE, OPTIONS, ACTOR)).rejects.toBeInstanceOf(ForbiddenError);
    expect(ORDER).not.toContain("permissions");
    expect(ORDER).not.toContain("users");

    mocks.assertActor.mockRejectedValueOnce(new AuthError("signed out"));
    await expect(executeImport(FILE, OPTIONS, ACTOR)).rejects.toBeInstanceOf(AuthError);
  });

  it("still reports other failures as a rolled-back import", async () => {
    mocks.assertActor.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(executeImport(FILE, OPTIONS, ACTOR)).resolves.toMatchObject({ rolledBack: true });
  });

  it("refuses a Turnstile secret Cloudflare rejects before opening the transaction", async () => {
    mocks.turnstile.mockRejectedValueOnce(new Error("turnstile secret rejected"));
    const result = await executeImport(FILE, OPTIONS, ACTOR);
    expect(result).toMatchObject({ rolledBack: true, errors: ["IMPORT_FAILED.settings"] });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.turnstile.mock.calls[0]!.slice(1, 3)).toEqual([FILE.tables.settings, OPTIONS]);
  });
});
