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
import { createSnippet } from "@/lib/snippet/service";
import { exportSnippets } from "@/lib/system/export-collectors";

type Row = Record<string, unknown>;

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
describe("F2 — a customer export carries only that customer's snippets", () => {
  const snippet = (id: string, scope: string, teamId: string | null, over: Row = {}) => ({
    id, scope, teamId, title: id, description: null, language: "text", osDialect: "ANY", content: "echo " + id, tags: [], isPrivate: true,
    createdBy: "u_mover", createdAt: new Date("2026-11-01T00:00:00Z"), ...over,
  });

  it("records the owning customer on the snippet", async () => {
    h.db.snippet.create.mockImplementation(async ({ data }: { data: Row }) => ({ ...data, createdAt: new Date() }));
    const created = await createSnippet({ title: "Private", content: "secret notes", isPrivate: true }, { userId: "u_mover", currentTeamId: "team_a", platformAdmin: false });
    expect(created).toMatchObject({ scope: "CUSTOMER", teamId: "team_a" });
  });

  it("leaves another customer's private snippet behind when its author moved here", async () => {
    // u_mover wrote a private snippet in team_a, then was transferred to team_b.
    const rows = [
      snippet("private-in-a", "CUSTOMER", "team_a"),
      snippet("written-in-b", "CUSTOMER", "team_b"),
      snippet("no-customer", "UNSCOPED", null),
      snippet("platform-shared", "PLATFORM", null, { isPrivate: false }),
    ];
    const findMany = vi.fn(async ({ where, skip }: { where: { teamId?: string }; skip?: number }) =>
      skip ? [] : rows.filter((row) => !where.teamId || row.teamId === where.teamId));
    const exported = await exportSnippets("team", "team_b", { snippet: { findMany } } as never);
    expect(exported).toEqual([expect.objectContaining({ id: "written-in-b", scope: "CUSTOMER", teamId: "team_b" })]);
    expect(JSON.stringify(findMany.mock.calls)).not.toContain("createdBy");
    expect(await exportSnippets("team", null, { snippet: { findMany } } as never)).toEqual([]);
  });
});
