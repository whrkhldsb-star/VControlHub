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
import { createApiToken } from "@/lib/api-token/service";
import { createSessionToken, revokeSessionToken, verifySessionToken, type SessionPayload } from "@/lib/auth/session";
import { AuthError } from "@/lib/errors";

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
describe("F10 — an API token cannot be issued from a cookie signed out on its device", () => {
  function issuanceQueries() {
    h.db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = sql(strings);
      if (query.includes("FROM teams")) return [{ id: values[0] }];
      if (query.includes('FROM "UserRole"')) return [];
      if (query.includes("FROM team_members")) return [{ permissions: ["api-token:manage", "health:read"] }];
      return [{ id: values[0] }];
    });
    h.db.apiToken.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "tok", ...data }));
  }

  it("re-checks the session id inside the issuing transaction", async () => {
    const row = customerRow();
    const signedOut = await signIn(row);
    const otherDevice = await signIn(row);
    issuanceQueries();
    await revokeSessionToken(signedOut.cookie, row.id);
    await expect(createApiToken({ session: signedOut.session, name: "cli", scopes: ["read"] })).rejects.toBeInstanceOf(AuthError);
    expect(h.db.apiToken.create).not.toHaveBeenCalled();
    await expect(createApiToken({ session: otherDevice.session, name: "cli", scopes: ["read"] })).resolves.toMatchObject({ token: expect.stringMatching(/^whr_/) });
  });

  it("serializes with sign-out on the account's user row", async () => {
    const row = customerRow();
    const { cookie, session } = await signIn(row);
    issuanceQueries();
    await createApiToken({ session, name: "cli", scopes: ["read"] });
    const issuerLock = h.db.$queryRaw.mock.calls.findIndex(([strings]) => /FROM "User" WHERE id = \? FOR UPDATE/.test(sql(strings)));
    const check = h.db.revokedSession.findUnique.mock.invocationCallOrder.at(-1)!;
    expect(h.db.$queryRaw.mock.invocationCallOrder[issuerLock]!).toBeLessThan(check);
    expect(check).toBeLessThan(h.db.apiToken.create.mock.invocationCallOrder[0]!);

    h.db.$queryRaw.mockClear();
    await revokeSessionToken(cookie, row.id);
    expect(sql(h.db.$queryRaw.mock.calls[0]![0])).toMatch(/UPDATE "User" SET "updatedAt" = "updatedAt" WHERE id = \? RETURNING id/);
    expect(h.db.$queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(h.db.revokedSession.createMany.mock.invocationCallOrder.at(-1)!);
  });

  it("refuses a cookie that expired while the request was in flight", async () => {
    const { session } = await signIn(customerRow());
    issuanceQueries();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 40 * 24 * 60 * 60 * 1000);
    await expect(createApiToken({ session, name: "cli", scopes: ["read"] })).rejects.toBeInstanceOf(AuthError);
  });
});
