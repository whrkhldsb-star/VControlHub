// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222030400_deployment_runs_submitted_before_their_link";

/**
 * Before 2026-12-01 a deployment's command was created first and the run's link written afterwards; an interrupted
 * request left the run PENDING and its command findable only by key: "deployment:<run id>", or before 2026-11-21
 * "deployment:<scope>:<key>", a key whose run now holds "v2:" + sha256 of [scope, key]. The migration links each such
 * run under the checks the hub's recovery applied, so the hub needs no key but "deployment:<run id>".
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("deployment runs submitted before their link", () => {
  const id = "w5c-deploy-" + randomUUID();
  const other = id + "-other";
  const v2 = (scope: string, key: string) => "v2:" + createHash("sha256").update(JSON.stringify([scope, key])).digest("hex");
  // The statements run over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, {
    deployment_runs: `"templateId" = '${id}'`,
    command_requests: `"title" = '${id}'`,
    deployment_rollback_runs: `"reason" = '${id}'`,
  });
  const run = (suffix: string, data: { idempotencyKey?: string; status?: string; commandRequestId?: string; renderedCommand?: string }) =>
    prisma.deploymentRun.create({ data: {
      id: `${id}-${suffix}`, templateId: id, teamId: id, createdBy: id, serverIds: [id], variables: {},
      renderedCommand: "deploy", status: "PENDING", ...data,
    } });
  const command = (key: string, data: { requesterId?: string; command?: string; status?: "PENDING_APPROVAL" | "RUNNING" | "COMPLETED"; serverId?: string } = {}) =>
    prisma.commandRequest.create({ data: {
      title: id, command: data.command ?? "deploy", teamId: id, requesterId: data.requesterId ?? id, initiatedByType: "ASSISTANT", origin: "DEPLOYMENT",
      idempotencyKey: key, status: data.status ?? "RUNNING", targets: { create: { serverId: data.serverId ?? id, status: "RUNNING" } },
    } });
  const links = async () => Object.fromEntries((await prisma.deploymentRun.findMany({ where: { templateId: id }, orderBy: { id: "asc" } }))
    .map(row => [row.id.slice(id.length + 1), [row.commandRequestId, row.status]]));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.createMany({ data: [id, other].map(userId => ({ id: userId, username: userId, passwordHash: "fixture" })) });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.createMany({ data: [id, other].map(serverId => ({ id: serverId, teamId: id, name: serverId, host: `${serverId}.invalid`, username: "fixture" })) });
    await prisma.commandTemplate.create({ data: { id, name: id, command: "deploy", variables: [], tags: [], teamId: id, createdById: id } });
  });
  afterAll(async () => {
    await prisma.deploymentRun.deleteMany({ where: { templateId: id } });
    await prisma.commandRequest.deleteMany({ where: { title: id } });
    await prisma.commandTemplate.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id: { in: [id, other] } } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id: { in: [id, other] } } });
    await prisma.$disconnect();
  });

  it("links each to the command its key names, under the recovery's checks, and only once", async () => {
    // Keyed by the run id (2026-11-21 to 2026-12-01), waiting for approval.
    await run("a-by-id", { idempotencyKey: v2(`team:${id}`, "browser-a") });
    const byId = await command(`deployment:${id}-a-by-id`, { status: "PENDING_APPROVAL" });
    // Keyed by the scoped key the 20261221010300 rewrite hashed on the run.
    await run("b-rewritten", { idempotencyKey: v2(`team:${id}`, "browser-b") });
    const rewritten = await command(`deployment:team:${id}:browser-b`);
    // Keyed by a scoped key the rewrite skipped (another run held its hash): the run still holds it.
    await run("c-kept-key", { idempotencyKey: `user:${id}:browser-c` });
    const keptKey = await command(`deployment:user:${id}:browser-c`, { status: "COMPLETED" });
    // Commands the recovery never accepted: another requester, other text, other targets.
    await run("d-other-requester", {});
    await command(`deployment:${id}-d-other-requester`, { requesterId: other });
    await run("e-other-text", {});
    await command(`deployment:${id}-e-other-text`, { command: "deploy --force" });
    await run("f-other-targets", {});
    await command(`deployment:${id}-f-other-targets`, { serverId: other });
    // Never submitted, and a run already settled: both left alone.
    await run("g-never-submitted", {});
    await run("h-failed", { status: "FAILED" });
    await command(`deployment:${id}-h-failed`);

    await migrate();
    const linked = await links();
    expect(linked).toEqual({
      "a-by-id": [byId.id, "PENDING"],
      "b-rewritten": [rewritten.id, "RUNNING"],
      // A finished command is settled when the runs are listed, as for every linked run.
      "c-kept-key": [keptKey.id, "RUNNING"],
      "d-other-requester": [null, "PENDING"],
      "e-other-text": [null, "PENDING"],
      "f-other-targets": [null, "PENDING"],
      "g-never-submitted": [null, "PENDING"],
      "h-failed": [null, "FAILED"],
    });
    await migrate();
    expect(await links()).toEqual(linked);
  });
});
