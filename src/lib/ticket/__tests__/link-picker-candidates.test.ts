import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    db: {
      $queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
      shareLink: { findFirst: fn(), findMany: fn(), findUniqueOrThrow: fn(), updateMany: fn(), deleteMany: fn() },
      shareAccessLog: { findMany: fn() }, team: { findFirst: fn() },
      alertRule: { findFirst: fn(), findUnique: fn() },
      alertIncident: { findMany: fn() },
      mediaItem: { findMany: fn(), createMany: fn(), updateMany: fn(), deleteMany: fn() },
      fileEntry: { findMany: fn() },
      ticket: { findFirst: fn() },
      server: { findMany: fn() },
      commandRequest: { findMany: fn() },
      backupRecord: { findFirst: fn(), findUnique: fn(), updateMany: fn(), deleteMany: fn() },
      user: { count: fn(), findMany: fn() },
      job: { count: fn() },
      notification: { deleteMany: fn() },
      storageNode: { findMany: fn() },
      userStorageAccess: { findMany: fn() },
      deploymentRollbackRun: { findMany: fn() },
    },
    audit: vi.fn(),
    guard: { session: null as unknown },
  };
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/concurrency/advisory-lock", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>(),
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/email", () => ({ sendAlertEmail: vi.fn() }));
vi.mock("@/lib/notification/telegram", () => ({ sendAlertTelegram: vi.fn() }));
const { listTicketLinkCandidates } = await import("@/lib/ticket/timeline");
const customerManager = { userId: "u_ops", roles: ["operator" as const], currentTeamId: "team_a" };

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S4-8: a ticket is linked by picking, not by typing internal ids", () => {
  it("offers the servers of the ticket's own customer that the caller may read", async () => {
    db.ticket.findFirst.mockResolvedValueOnce({ id: "t1", teamId: "team_a" });
    db.server.findMany.mockResolvedValueOnce([{ id: "srv1", name: "web-1", host: "10.0.0.1" }]);
    const result = await listTicketLinkCandidates({ ticketId: "t1", kind: "server", q: "web_%", session: { ...customerManager, roles: ["operator"] } });
    expect(result).toEqual([{ id: "srv1", label: "web-1", detail: "10.0.0.1" }]);
    const where = JSON.stringify(db.server.findMany.mock.calls[0]![0].where);
    expect(where).toContain('"teamId":"team_a"');
    // The typed text is matched as text, not as LIKE wildcards.
    expect(where).toContain("web\\\\_\\\\%");
  });

  it("hides a command title made from the command text from someone who may not read the command", async () => {
    db.ticket.findFirst.mockResolvedValueOnce({ id: "t1", teamId: "team_a" });
    db.$queryRaw.mockResolvedValueOnce([
      { id: "c1", label: "", detail: "COMPLETED", createdAt: new Date("2026-12-01T00:00:00Z"), titleHidden: true },
    ]);
    const [candidate] = await listTicketLinkCandidates({ ticketId: "t1", kind: "command", session: { userId: "u_reader", roles: ["viewer"], currentTeamId: "team_a", permissions: ["command:read", "ticket:manage"] } });
    expect(candidate).toMatchObject({ id: "c1", label: "", titleHidden: true, detail: "COMPLETED" });
  });
});
