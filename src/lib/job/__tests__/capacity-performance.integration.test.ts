// @vitest-environment node
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getJobBacklogMetrics } from "../metrics";
import { claimNextJob } from "../service";

/** Count actual database round trips, independently of runner speed and PostgreSQL's choice of index. */
async function measureReads<T>(operation: () => Promise<T>) {
  const driver = vi.spyOn(pg.Client.prototype, "query");
  try {
    const result = await operation();
    const reads = driver.mock.calls
      .map(([arg]) => typeof arg === "string" ? arg : (arg as { text?: string }).text ?? "")
      // PostgreSQL NOTIFY is a fire-and-forget write that can land during the next operation.
      .filter(sql => /^\s*(WITH|SELECT)\b/i.test(sql) && !/^\s*SELECT\s+pg_notify\(/i.test(sql));
    return { result, reads };
  } finally {
    driver.mockRestore();
  }
}

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("job admission and backlog query budgets", () => {
  const id = "capacity-" + randomUUID();
  const [first, second, free] = [id + "-a", id + "-b", id + "-c"] as const;
  const session = { userId: id, currentTeamId: id, roles: ["admin" as const] };
  const job = { type: "vps-backup.create", title: id, payload: {}, teamId: id, createdBy: id };
  const claim = (types: string[]) => claimNextJob({ workerId: id, types });
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "not-a-login-hash" } });
    await prisma.server.createMany({ data: [first, second, free].map(serverId => ({
      id: serverId, name: serverId, teamId: id, host: "node.invalid", username: "root",
    })) });
  });
  beforeEach(async () => {
    for (const scope of ["GLOBAL", "PER_TEAM", "PER_USER", "PER_NODE"]) vi.stubEnv("JOB_MAX_CONCURRENT_" + scope, "8");
    vi.stubEnv("JOB_MAX_CONCURRENT_PER_SERVER", "1");
    await prisma.job.create({ data: {
      ...job, id, targetServerId: first, status: "RUNNING", leaseExpiresAt: new Date(Date.now() + 60_000),
    } });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await prisma.job.deleteMany({ where: { teamId: id } });
  });

  it("reserves all targets together across command and single-server job types, in either order", async () => {
    const request = await prisma.commandRequest.create({ data: {
      teamId: id, title: id, command: "uptime", status: "APPROVED", requesterId: id, initiatedByType: "USER", origin: "USER_UI",
      targets: { create: [{ serverId: first }, { serverId: second }] },
    } });
    const command = await prisma.job.create({ data: {
      ...job, type: "command.execution", priority: 20, payload: { commandRequestId: request.id, executionEpoch: 0 },
    } });
    expect(await claim(["command.execution"])).toBeNull();
    await prisma.job.update({ where: { id }, data: { leaseExpiresAt: new Date(0) } });
    expect(await claim(["command.execution"])).toMatchObject({ id: command.id });
    await prisma.job.createMany({ data: [first, second, free].map((serverId, index) => ({
      ...job, type: "download.execute", targetServerId: serverId, priority: 3 - index,
    })) });
    expect(await claim(["download.execute"])).toMatchObject({ targetServerId: free });
    expect(await claim(["download.execute"])).toBeNull();
  });

  it.each([1, 2048])("keeps one candidate read and one backlog read past %i blocked jobs", async size => {
    await prisma.$executeRaw`
      INSERT INTO jobs (id, type, title, payload, "teamId", "targetServerId", priority, "updatedAt")
      SELECT ${id} || n, 'queue-' || (n % 32), 'waiting', '{}'::jsonb, ${id}, ${first}, 100, now()
      FROM generate_series(1, ${size}::int) n
    `;
    await prisma.job.create({ data: { ...job, type: "queue-0", targetServerId: free } });
    const admission = await measureReads(() => claim(Array.from({ length: 32 }, (_, i) => "queue-" + i)));
    expect(admission.result?.targetServerId).toBe(free);
    // One advisory lock followed by a single candidate, including every enabled budget.
    expect(admission.reads).toHaveLength(2);
    expect(admission.reads[0]).toMatch(/pg_advisory_xact_lock/i);
    expect(admission.reads[1]).toMatch(/LIMIT 1\b/i);
    const snapshot = await measureReads(() => getJobBacklogMetrics(session));
    expect(snapshot.result).toMatchObject({ total: size + 2, pending: size, running: 2 });
    expect(snapshot.reads).toHaveLength(1);
    expect(snapshot.result.byType).toHaveLength(Math.min(20, size + 2));
  });
});
