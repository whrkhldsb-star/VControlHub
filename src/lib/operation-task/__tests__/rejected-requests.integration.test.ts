// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TeamSession } from "@/lib/auth/team-scope";
import { failedTaskSummary } from "@/lib/dashboard/attention-queries";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import type { OperationTaskListResult } from "../dto";
import { listOperationTaskResult } from "../service";

/** A request its reviewer turned down never ran. Real PostgreSQL. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("rejected requests in the task centre and on the dashboard", () => {
  const prefix = `rejected-${randomUUID()}`;
  const session: TeamSession = { userId: prefix, currentTeamId: prefix, roles: [], permissions: ["task:read", "command:read", "deploy:read"] };
  const command = { teamId: prefix, requesterId: prefix, initiatedByType: "USER" as const, origin: "USER_UI" as const, command: "hostname" };
  const ids = (result: OperationTaskListResult) => result.tasks.map(task => task.id).sort();
  let rejected = "";
  let failed = "";
  let deployment = "";

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash" } });
    rejected = (await prisma.commandRequest.create({ data: { ...command, title: "turned down", status: "REJECTED" } })).id;
    failed = (await prisma.commandRequest.create({ data: { ...command, title: "exit 1", status: "FAILED" } })).id;
    const deploy = await prisma.commandRequest.create({ data: { ...command, title: "deploy", status: "REJECTED" } });
    const template = await prisma.commandTemplate.create({ data: { name: prefix, command: "true", teamId: prefix } });
    deployment = (await prisma.deploymentRun.create({ data: {
      templateId: template.id, teamId: prefix, commandRequestId: deploy.id, createdBy: prefix, status: "REJECTED",
      variables: {}, renderedCommand: "true", serverIds: [],
    } })).id;
  });

  afterAll(async () => {
    await prisma.deploymentRun.deleteMany({ where: { teamId: prefix } });
    await prisma.commandTemplate.deleteMany({ where: { teamId: prefix } });
    await prisma.commandRequest.deleteMany({ where: { teamId: prefix } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  it("[U2-11] counts, filters and rolls up rejected requests apart from failures", async () => {
    const all = await listOperationTaskResult({}, session);
    expect(Object.fromEntries(all.tasks.map(task => [task.id, task.status]))).toEqual({
      [`command:${rejected}`]: "rejected", [`command:${failed}`]: "failed", [`deployment:${deployment}`]: "rejected",
    });
    expect(all.counts).toEqual({ all: 3, running: 0, awaitingApproval: 0, failed: 1, rejected: 2 });
    expect(all.failureSummary.map(item => [item.total, item.latestTaskId])).toEqual([[1, `command:${failed}`]]);
    expect(all.sourceSummary.find(item => item.source === "command")).toMatchObject({ total: 2, attention: 1, failed: 1 });

    expect(ids(await listOperationTaskResult({ status: "failed" }, session))).toEqual([`command:${failed}`]);
    expect(ids(await listOperationTaskResult({ status: "rejected" }, session)))
      .toEqual([`command:${rejected}`, `deployment:${deployment}`].sort());
    expect(ids(await listOperationTaskResult({ status: ["failed", "running", "pending"] }, session))).toEqual([`command:${failed}`]);
    expect((await listOperationTaskResult({ sort: "attention" }, session)).tasks[0]?.id).toBe(`command:${failed}`);

    expect(await failedTaskSummary(session, new Date(Date.now() + 1_000)))
      .toMatchObject({ count: 1, latest: { id: failed, source: "command", title: "exit 1" } });
  });
});
