// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  csrfFetch: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  requireApiPermission: vi.fn(),
  requireApiSession: vi.fn(),
  requirePagePermission: vi.fn(),
  writeAuditLog: vi.fn(),
  auditUserAction: vi.fn(),
  auditSystemAction: vi.fn(),
  assertUserInActorScope: vi.fn(),
  assertServerTeamAccess: vi.fn(),
  dockerRequest: vi.fn(),
  runFile: vi.fn(),
  recentRuns: vi.fn(),
  prisma: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    user: { findUnique: vi.fn(), update: vi.fn() },
    playbook: { findMany: vi.fn(), findFirst: vi.fn() },
    commandTemplate: { count: vi.fn(), findMany: vi.fn(), createMany: vi.fn() },
    server: { findMany: vi.fn() },
    quickService: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, isUniqueViolation: () => false }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: mocks.refresh }),
  usePathname: () => "/users",
}));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: mocks.requireApiSession,
  isSessionPayload: (value: unknown) => !(value instanceof Response),
}));
vi.mock("@/lib/auth/audit-log", () => ({
  writeAuditLog: mocks.writeAuditLog,
  auditUserAction: mocks.auditUserAction,
  auditSystemAction: mocks.auditSystemAction,
}));
vi.mock("@/lib/user/row-lock", () => ({ assertCurrentUserManager: vi.fn(), lockManagedAccount: vi.fn() }));
vi.mock("@/lib/user/admin-invariant", () => ({
  assertAdminAccessMayBeRemoved: vi.fn(),
  withAdminInvariantLock: (run: (db: unknown) => unknown) => mocks.prisma.$transaction(run),
  withAccountTransaction: (run: (db: unknown) => unknown) => mocks.prisma.$transaction(run),
}));
vi.mock("@/lib/auth/team-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/team-scope")>()),
  assertUserInActorScope: mocks.assertUserInActorScope,
}));
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  accountWideLockedUntilAsync: vi.fn(async () => null),
}));
vi.mock("@/lib/auth/login-lockout", () => ({ clearAccountLoginLockoutsAsync: vi.fn() }));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
import { en as auditEn, zh as auditZh } from "@/lib/i18n/dictionaries/audit";
import { updateUserSchema, USER_PATCH_ACTIONS } from "@/lib/user/schema";
import { USER_DISPLAY_NAME_MAX } from "@/lib/user/limits";

const usersRoute = await import("@/app/api/users/route");

const admin = { userId: "admin1", username: "root", roles: ["admin"], mustChangePassword: false, currentTeamId: null, user: { id: "admin1" } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.$transaction.mockImplementation(async (run: (db: typeof mocks.prisma) => unknown) => run(mocks.prisma));
  mocks.requireApiPermission.mockResolvedValue({ session: admin });
  mocks.requireApiSession.mockResolvedValue(admin);
  mocks.assertUserInActorScope.mockResolvedValue(undefined);
  mocks.recentRuns.mockResolvedValue({});
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("S2-9: editing a user's display name", () => {
  it("accepts a rename with its name, an empty one (the username is shown), and nothing longer or broken", () => {
    expect(USER_PATCH_ACTIONS).toContain("update_display_name");
    expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name", displayName: "Ops lead" }).success).toBe(true);
    expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name", displayName: "" }).success).toBe(true);
    expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name" }).success).toBe(false);
    expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name", displayName: "a".repeat(USER_DISPLAY_NAME_MAX + 1) }).success).toBe(false);
    expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name", displayName: "two\nlines" }).success).toBe(false);
  });

  const patch = (body: Record<string, unknown>) => usersRoute.PATCH(new Request("http://local/api/users", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  const target = { username: "bob", displayName: "Bobby", twoFactorEnabled: false, teamMembership: { teamId: "team-a" } };

  it("changes only the name, and records from what to what", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue(target);
    const response = await patch({ userId: "u2", action: "update_display_name", displayName: "  Robert  " });
    expect(response.status).toBe(200);
    // Sessions, API tokens and sign-in state stay: no epoch bump, no token revocation.
    expect(mocks.prisma.user.update).toHaveBeenCalledWith({ where: { id: "u2" }, data: { displayName: "Robert" } });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "user.display_name_update",
      severity: "INFO",
      teamId: "team-a",
      detail: { targetUsername: "bob", previousDisplayName: "Bobby", displayName: "Robert" },
    }), mocks.prisma);
  });

  it("clears the name with an empty one, and does nothing for the name the account already has", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue(target);
    expect((await patch({ userId: "u2", action: "update_display_name", displayName: "" })).status).toBe(200);
    expect(mocks.prisma.user.update).toHaveBeenCalledWith({ where: { id: "u2" }, data: { displayName: null } });

    vi.clearAllMocks();
    mocks.prisma.$transaction.mockImplementation(async (run: (db: typeof mocks.prisma) => unknown) => run(mocks.prisma));
    mocks.requireApiPermission.mockResolvedValue({ session: admin });
    mocks.prisma.user.findUnique.mockResolvedValue(target);
    expect((await patch({ userId: "u2", action: "update_display_name", displayName: "Bobby" })).status).toBe(200);
    expect(mocks.prisma.user.update).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("labels the new audit action in both languages", () => {
    expect(auditZh["audit.action.user.display_name_update"]).toBeTruthy();
    expect(auditEn["audit.action.user.display_name_update"]).toBeTruthy();
    expect(auditEn["audit.detailKey.previousDisplayName"]).toBe("Previous display name");
  });
});
