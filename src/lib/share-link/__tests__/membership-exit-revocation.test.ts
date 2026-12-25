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
import { createSessionToken, verifySessionToken, type SessionPayload } from "@/lib/auth/session";
import { importTeamMembers } from "@/lib/system/import-executors-tenancy";
import { applyCustomerMembership } from "@/lib/user";
import { setAccountType } from "@/lib/user/account-type";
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
const at = new Date("2026-11-28T01:00:00Z");

// ─────────────────────────────────────────────────────────────────────────────
describe("F7 — public share links end with every membership exit", () => {
  const revokedFor = (teamId: string, userId = "u_x") => ({ where: { createdBy: userId, teamId, revokedAt: null }, data: { revokedAt: expect.any(Date) } });

  it("revokes the old customer's links when an account moves to another customer", async () => {
    h.db.teamMember.findUnique.mockResolvedValue({ teamId: "team_old" });
    await applyCustomerMembership(h.db as never, { teamId: "team_new", userId: "u_x", identityTemplateId: "tpl" });
    expect(h.db.shareLink.updateMany).toHaveBeenCalledWith(revokedFor("team_old"));

    h.db.shareLink.updateMany.mockClear();
    h.db.teamMember.findUnique.mockResolvedValue({ teamId: "team_new" });
    await applyCustomerMembership(h.db as never, { teamId: "team_new", userId: "u_x", identityTemplateId: "other-tpl" });
    expect(h.db.shareLink.updateMany).not.toHaveBeenCalled();
  });

  it("revokes them when a configuration import moves the member", async () => {
    h.db.team.findMany.mockResolvedValue([{ id: "team_new" }]);
    h.db.user.findMany.mockResolvedValue([{ id: "u_x", teamMembership: { teamId: "team_old" }, roles: [] }]);
    h.db.identityTemplate.findMany.mockResolvedValue([{ id: "tpl" }]);
    h.db.teamMember.findMany.mockResolvedValue([{ userId: "u_x", teamId: "team_old" }]);
    h.db.teamMember.findUnique.mockResolvedValue({ teamId: "team_old" });
    const counts = { created: 0, updated: 0, skipped: 0 };
    await importTeamMembers(h.db as never, { teamMembers: [{ teamId: "team_new", userId: "u_x", identityTemplateId: "tpl", joinedAt: at.toISOString() }] } as never,
      { dryRun: false, overwriteExisting: true, importUsers: true, importSettings: false }, counts);
    expect(counts.updated).toBe(1);
    expect(h.db.shareLink.updateMany).toHaveBeenCalledWith(revokedFor("team_old"));
  });

  it("revokes them when the account is promoted to platform administrator", async () => {
    const actor = adminRow();
    const { session } = await signIn(actor, { currentTeamId: null });
    h.db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      sql(strings).includes('JOIN "UserRole" ur') ? [{ status: "ACTIVE", passwordHash: actor.passwordHash, sessionEpoch: 0, mustChangePassword: false }] : [{ id: "x" }]);
    h.db.role.findUnique.mockResolvedValue({ id: "role_admin" });
    h.db.teamMember.findUnique.mockResolvedValue({ teamId: "team_old" });
    await setAccountType("u_x", { type: "admin" }, session);
    expect(h.db.shareLink.updateMany).toHaveBeenCalledWith(revokedFor("team_old"));
    expect(h.db.userRole.upsert).toHaveBeenCalled();
  });
});
