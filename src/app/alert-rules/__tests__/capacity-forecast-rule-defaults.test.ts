import { beforeEach, describe, expect, it, vi } from "vitest";

import { CAPACITY_RULE_DEFAULTS, USAGE_RULE_DEFAULTS } from "@/app/alert-rules/create-rule-form";
import { isCapacityMetric } from "@/app/alert-rules/alert-rule-types";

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

describe("S4-P2-4: a capacity-forecast rule starts from the direction that alarms", () => {
  it("defaults days-remaining metrics to “at most 14 days”, usage metrics to “at least 85”", () => {
    expect(CAPACITY_RULE_DEFAULTS).toEqual({ operator: "lte", threshold: 14 });
    expect(USAGE_RULE_DEFAULTS).toEqual({ operator: "gte", threshold: 85 });
    for (const metric of ["capacity_cpu_days", "capacity_mem_days", "capacity_disk_days"]) expect(isCapacityMetric(metric)).toBe(true);
    for (const metric of ["cpu_usage", "disk_usage", "server_offline", "load_avg"]) expect(isCapacityMetric(metric)).toBe(false);
  });
});
