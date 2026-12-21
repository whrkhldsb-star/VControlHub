// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { claimNextServerAgentJob } from "../agent-service";
import { tokenHash } from "../agent/identity";

const MIGRATION = "20261222030200_agent_jobs_claimed_without_a_lease";

/**
 * A release before 2026-08-25 claimed Agent jobs without a lease and gave a claim up 90 seconds after it was made.
 * The migration records that moment as the claim's lease, and the poll (which reads leases alone) expires it.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("Agent jobs claimed without a lease", () => {
  const id = `w5c-claim-${randomUUID().slice(0, 8)}`;
  const credential = tokenHash(`vca_${id}_${"c".repeat(43)}`);
  // The statements run over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { server_agent_jobs: `"serverId" = '${id}'` });
  const rows = () => prisma.serverAgentJob.findMany({ where: { serverId: id }, orderBy: { id: "asc" } });
  const job = (suffix: string, data: Record<string, unknown>) =>
    prisma.serverAgentJob.create({ data: { id: `${id}-${suffix}`, serverId: id, command: "true", timeoutMs: 60_000, ...data } });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.server.create({ data: { id, name: id, host: `${id}.invalid`, username: "root", tags: [],
      managementMode: "AGENT", agentTokenHash: credential, agentLastSeenAt: new Date() } });
  });
  afterAll(async () => {
    await prisma.serverAgentJob.deleteMany({ where: { serverId: id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("get the lease the hub gave them, and the next poll expires the silent one", async () => {
    const longAgo = new Date(Date.now() - 600_000);
    const justNow = new Date(Date.now() - 30_000);
    const live = new Date(Date.now() + 60_000);
    await job("a-silent", { status: "CLAIMED", claimedAt: longAgo, createdAt: longAgo });
    await job("b-recent", { status: "CLAIMED", claimedAt: justNow, createdAt: justNow });
    await job("c-leased", { status: "CLAIMED", claimedAt: justNow, createdAt: justNow, claimTokenHash: credential, leaseExpiresAt: live });

    await migrate();
    const migrated = await rows();
    expect(migrated.map(row => [row.id.slice(id.length + 1), row.leaseExpiresAt])).toEqual([
      ["a-silent", new Date(longAgo.getTime() + 90_000)], ["b-recent", new Date(justNow.getTime() + 90_000)], ["c-leased", live],
    ]);
    await migrate();
    expect(await rows()).toEqual(migrated);

    await expect(claimNextServerAgentJob(id, credential)).resolves.toEqual({ status: "idle" });
    expect((await rows()).map(row => [row.id.slice(id.length + 1), row.status, row.completedAt])).toEqual([
      // Asked to stop: the remote outcome stays unknown until the Agent answers.
      ["a-silent", "CANCELLED", null], ["b-recent", "CLAIMED", null], ["c-leased", "CLAIMED", null],
    ]);
  });
});
