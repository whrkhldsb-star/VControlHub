import { beforeEach, describe, expect, it, vi } from "vitest";
import { budgetAlertActionUrl, budgetDeliveryPeriodKey } from "@/lib/cost/budget-deliveries";

const { db, outbox, guard } = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    db: {
      $queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
      alertRule: { findFirst: fn(), findUnique: fn() },
      alertIncident: { findMany: fn() },
      itsmEvent: { findFirst: fn(), findMany: fn(), findUnique: fn(), update: fn() },
      team: { findFirst: fn(), findMany: fn() },
      user: { findMany: fn() },
      server: { findMany: fn() },
      userServerAccess: { findFirst: fn() },
    },
    outbox: {
      scheduleDelivery: vi.fn(), lockOutboundStream: vi.fn(), readTicketSnapshot: vi.fn(),
      enqueueTicketEvent: vi.fn(), listOutboundBacklog: vi.fn(), eventsWithQueuedDelivery: vi.fn(),
    },
    guard: { session: null as unknown },
    audit: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));

const operator = { userId: "u_ops", username: "ops", roles: ["operator" as const], mustChangePassword: false, currentTeamId: "team_a" };

beforeEach(() => {
  vi.clearAllMocks();
  for (const group of Object.values(db)) {
    if (typeof group === "function") (group as ReturnType<typeof vi.fn>).mockReset();
    else for (const method of Object.values(group)) method.mockReset();
  }
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(db));
  db.$queryRaw.mockResolvedValue([]);
  outbox.eventsWithQueuedDelivery.mockResolvedValue(new Set());
  outbox.listOutboundBacklog.mockResolvedValue(new Map());
  guard.session = operator;
});

describe("S4-P2-5: passing the limit is told apart from passing the warning threshold", () => {
  it("files the two stages of one period under separate receipts and addresses", () => {
    expect(budgetDeliveryPeriodKey("2026-11-01", "threshold")).toBe("2026-11-01");
    expect(budgetDeliveryPeriodKey("2026-11-01", "exhausted")).toBe("2026-11-02");
    expect(budgetAlertActionUrl("b1", "2026-11-01", "threshold")).toBe("/cost-summary?budget=b1&periodStart=2026-11-01");
    expect(budgetAlertActionUrl("b1", "2026-11-01", "exhausted")).toBe("/cost-summary?budget=b1&periodStart=2026-11-01&stage=exhausted");
  });
});
