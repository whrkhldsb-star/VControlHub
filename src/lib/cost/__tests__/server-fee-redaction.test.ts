import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A server's monthly fee names the server and its provider. An account that cannot read that server (no
 * server:read, or a server outside what it may see) gets the amount with the server's details taken out,
 * also in the answer to its own edit of the entry.
 */
const { db, tx } = vi.hoisted(() => {
  const tx = { $queryRaw: vi.fn(async () => []), costEntry: { findFirst: vi.fn(), update: vi.fn() } };
  return { tx, db: {
    costEntry: { findFirst: vi.fn() },
    server: { findMany: vi.fn() },
    $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
  } };
});
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/cost/service-snapshots", () => ({ markCostDaysChanged: vi.fn(async () => undefined) }));

const { getCostEntry, updateCostEntry } = await import("@/lib/cost/service-entries");

const fee = {
  id: "fee", category: "vps", provider: "Hetzner", amount: new Prisma.Decimal("12.50"), currency: "EUR", effectiveDate: new Date("2026-12-01"),
  notes: "web-1 in Falkenstein", createdById: null, sourceType: "server_monthly", sourceRef: "srv-web-1",
  tags: ["source:server_monthly", "category:vps", "provider:hetzner", "server:srv-web-1", "team:ops"], teamId: "team",
  createdAt: new Date("2026-12-01"), updatedAt: new Date("2026-12-01"),
};
const redacted = { provider: "VPS", sourceRef: null, notes: null, tags: ["source:server_monthly", "category:vps", "team:ops"], amount: "12.50" };
const viewer = (permissions: string[]) => ({ userId: "u", roles: [], permissions, currentTeamId: "team" }) as never;

describe("a server's monthly fee", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.costEntry.findFirst.mockResolvedValue(fee);
    tx.costEntry.findFirst.mockResolvedValue(fee);
    tx.costEntry.update.mockResolvedValue(fee);
  });

  it("keeps the server's details for an account that can read that server", async () => {
    db.server.findMany.mockResolvedValue([{ id: "srv-web-1" }]);
    expect(await getCostEntry("fee", viewer(["cost:read", "server:read"]))).toMatchObject({ provider: "Hetzner", sourceRef: "srv-web-1", notes: fee.notes, tags: fee.tags });
  });

  it("takes them out for an account without server:read", async () => {
    expect(await getCostEntry("fee", viewer(["cost:read"]))).toMatchObject(redacted);
    expect(db.server.findMany).not.toHaveBeenCalled();
  });

  it("takes them out when the server is outside what the account may see", async () => {
    db.server.findMany.mockResolvedValue([]);
    expect(await getCostEntry("fee", viewer(["cost:read", "server:read"]))).toMatchObject(redacted);
  });

  it("cannot be edited: the next synchronisation would write it back", async () => {
    await expect(updateCostEntry("fee", { amount: "10.00" }, viewer(["cost:manage"]))).rejects.toThrow(/调整条目/);
    expect(tx.costEntry.update).not.toHaveBeenCalled();
  });
});
