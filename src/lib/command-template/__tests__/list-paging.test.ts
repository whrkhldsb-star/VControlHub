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
vi.mock("@/lib/i18n/translations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n/translations")>()),
  getServerLocale: async () => "en",
}));

import type { Permission } from "@/lib/auth/rbac";
import { listTemplatePage } from "@/lib/command-template/service";
import { TEMPLATE_LIST_LIMIT, TEMPLATE_LIST_MAX_OFFSET } from "@/lib/command-template/list-limits";
const templatesRoute = await import("@/app/api/command-templates/route");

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

describe("S5-5: the templates list says how many it shows of how many, and loads the rest", () => {
  const session = { userId: "u1", username: "op", roles: [], permissions: ["command:read"] as Permission[], currentTeamId: "team-a" };
  const dbRow = (id: string) => ({
    id, name: `Template ${id}`, description: null, command: "uptime", rollbackCommand: null, variables: [], tags: [], isBuiltin: false,
    createdById: "u1", teamId: "team-a", createdAt: new Date("2026-01-01T00:00:00Z"), creator: null,
  });

  beforeEach(() => {
    // Every built-in template is seeded already; the list itself holds seven.
    mocks.prisma.commandTemplate.count.mockImplementation(async (args?: { where?: Record<string, unknown> }) =>
      args?.where && Object.keys(args.where).length === 1 && args.where.isBuiltin === true ? 1_000 : 7);
  });

  it("reads one page from where it starts, in a stable order, with the total", async () => {
    mocks.prisma.commandTemplate.findMany.mockResolvedValue([dbRow("c"), dbRow("d"), dbRow("e")]);
    const page = await listTemplatePage(session, 2, 2);
    expect(page).toMatchObject({ truncated: true, limit: 2, offset: 2, total: 7 });
    expect(page.rows.map((row) => row.id)).toEqual(["c", "d"]);
    expect(mocks.prisma.commandTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
      skip: 2,
      take: 3,
      orderBy: [{ isBuiltin: "desc" }, { name: "asc" }, { id: "asc" }],
    }));
    expect(TEMPLATE_LIST_LIMIT).toBe(200);
  });

  it("serves a later page through the API, and refuses an offset past the bound", async () => {
    mocks.requireApiPermission.mockResolvedValue({ session });
    mocks.prisma.commandTemplate.findMany.mockResolvedValue([dbRow("x")]);
    const response = await templatesRoute.GET(new Request("http://local/api/command-templates?offset=200"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ truncated: false, offset: 200, total: 201 });
    expect(mocks.prisma.commandTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 200, take: 201 }));

    const refused = await templatesRoute.GET(new Request(`http://local/api/command-templates?offset=${TEMPLATE_LIST_MAX_OFFSET + 1}`));
    expect(refused.status).toBe(400);
  });
});
