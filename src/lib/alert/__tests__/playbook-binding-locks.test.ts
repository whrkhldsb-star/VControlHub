import { beforeEach, describe, expect, it, vi } from "vitest";
import { getLockKeys } from "@/lib/concurrency/advisory-lock";

const { prismaMock, locks } = vi.hoisted(() => {
  const locks: Array<[number, number]> = [];
  const prismaMock = {
    $transaction<T>(callback: (tx: unknown) => Promise<T>) { return callback(this); },
    $executeRaw: (_sql: TemplateStringsArray, k1: number, k2: number) => { locks.push([k1, k2]); return Promise.resolve(1); },
    alertRule: { count: vi.fn(), create: vi.fn(), findFirst: vi.fn() },
    playbook: { findMany: vi.fn() },
    server: { findFirst: vi.fn() },
  };
  return { prismaMock, locks };
});

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/playbook/run-queue", () => ({ queuePlaybookRunWithClient: vi.fn() }));

const { createAlertRule, lockAlertPlaybookBindings } = await import("../service");
const { queueIncidentRemediation } = await import("../remediation");

// "pb-53628" and "pb-102152" have the same lock key, so they must share one lock and still both be kept.
const ids = ["pb-2", "pb-53628", "pb-1", "pb-102152", "pb-2"];
const lifecycle = getLockKeys("playbook-lifecycle", "").k1;
const playbookLocks = () => locks.filter(([k1]) => k1 === lifecycle).map(([, k2]) => k2);
const fireInput = (playbookIds: string[]) => ({
  ruleId: "rule1", ruleName: "CPU", teamId: "team1", serverId: "srv1", serverName: "web", playbookIds,
  metric: "cpu_usage", operator: "gte", threshold: 90, value: 95,
}) as unknown as Parameters<typeof queueIncidentRemediation>[1];

describe("alert playbook binding locks", () => {
  beforeEach(() => {
    locks.length = 0;
    vi.clearAllMocks();
  });

  it("are taken once per lock key in ascending key order, and every distinct id is kept", async () => {
    const ordered = await lockAlertPlaybookBindings(prismaMock as never, ids);

    expect(new Set(ordered)).toEqual(new Set(["pb-1", "pb-2", "pb-53628", "pb-102152"]));
    expect(ordered).toHaveLength(4);
    const keys = playbookLocks();
    expect(keys).toEqual([...new Set(ordered.map((id) => getLockKeys("playbook-lifecycle", id).k2))]);
    expect(keys).toEqual([...keys].sort((a, b) => a - b));
    expect(keys).toHaveLength(3);
  });

  it("are taken in the same order by a rule write and by an incident's remediation", async () => {
    prismaMock.playbook.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({ id, steps: [] })));
    prismaMock.alertRule.count.mockResolvedValue(0);
    prismaMock.alertRule.create.mockResolvedValue({ id: "rule1" });
    await createAlertRule({ name: "CPU", metric: "cpu_usage", operator: "gte", threshold: 90, playbookIds: ids });
    const ruleWrite = playbookLocks();

    locks.length = 0;
    prismaMock.alertRule.findFirst.mockResolvedValue({ playbookIds: ["pb-53628", "pb-102152"] });
    prismaMock.server.findFirst.mockResolvedValue({ teamId: "team1" });
    prismaMock.playbook.findMany.mockResolvedValue([]);
    await queueIncidentRemediation(prismaMock as never, fireInput([...ids].reverse()), "inc1", new Date());

    expect(playbookLocks()).toEqual(ruleWrite);
    expect(ruleWrite).toHaveLength(3);
    // Both playbooks behind the shared key are still looked up and queued.
    expect(prismaMock.playbook.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: { in: expect.arrayContaining(["pb-53628", "pb-102152"]) } }),
    }));
  });
});
