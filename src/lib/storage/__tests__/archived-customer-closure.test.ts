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
vi.mock("@/lib/command/target-output", () => ({ COMMAND_DETAIL_OUTPUT_TAIL_CHARS: 8000, fetchTargetOutputTails: h.fetchTargetOutputTails }));
vi.mock("@/lib/command/visibility", async (original) => ({
  ...(await original<typeof import("@/lib/command/visibility")>()),
  withVisibleCommandLogs: async (rows: unknown[]) => rows,
}));

import { handleLocalStorageGet } from "@/app/api/storage/local/route-get";
import { getAuditEvidenceChain } from "@/lib/composition/audit-chain";
import { type SessionPayload } from "@/lib/auth/session";
import { assertStorageAccess, getStorageAccessCapabilities } from "@/lib/storage/access-control";
import { listStorageNodes } from "@/lib/storage/service-nodes";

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
describe("F8 — an archived customer's files and commands stay closed until it is restored", () => {
  const allCustomers = { userId: "u_admin", username: "admin", roles: ["admin"], mustChangePassword: false, currentTeamId: null } as SessionPayload;
  const liveOwner = { team: { isNot: { deletedAt: { not: null } } } };

  it("excludes archived owners from the command anchor of the evidence chain", async () => {
    h.db.commandRequest.findFirst.mockResolvedValue(null);
    await expect(getAuditEvidenceChain("cr-1", allCustomers)).rejects.toThrow();
    expect(h.db.commandRequest.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: "cr-1", ...liveOwner } });
  });

  it("excludes them from the storage gate, capability lookups and listings", async () => {
    h.db.storageNode.findFirst.mockResolvedValue(null);
    await expect(assertStorageAccess({ session: allCustomers, storageNodeId: "n1", relativePath: "a.txt", operation: "read" }))
      .resolves.toMatchObject({ allowed: false });
    expect(h.db.storageNode.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: "n1", ...liveOwner } });

    await getStorageAccessCapabilities({ session: allCustomers, targets: [{ storageNodeId: "n1", relativePath: "a.txt" }] });
    expect(h.db.storageNode.findMany.mock.calls.at(-1)![0]).toMatchObject({ where: { id: { in: ["n1"] }, ...liveOwner } });

    await listStorageNodes(allCustomers);
    expect(h.db.storageNode.findMany.mock.calls.at(-1)![0]).toMatchObject({ where: liveOwner });

    const customer = { userId: "u_1", roles: [], permissions: ["storage:read"], currentTeamId: "team_a" } as unknown as SessionPayload;
    await assertStorageAccess({ session: customer, storageNodeId: "n1", relativePath: "a.txt", operation: "read" });
    expect(h.db.storageNode.findFirst.mock.calls.at(-1)![0]).toMatchObject({ where: { id: "n1", teamId: "team_a", team: { deletedAt: null } } });
  });

  it("serves no local file of an archived customer", async () => {
    h.db.fileEntry.findFirst.mockResolvedValue(null);
    const response = await handleLocalStorageGet(new Request("http://hub.test/api/storage/local?path=a.txt&nodeId=n1"), allCustomers, "en");
    expect(response.status).toBe(404);
    expect(h.db.fileEntry.findFirst.mock.calls[0]![0]).toMatchObject({ where: { storageNodeId: "n1", storageNode: { driver: "LOCAL", ...liveOwner } } });
  });
});
