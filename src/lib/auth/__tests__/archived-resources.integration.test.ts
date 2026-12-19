// @vitest-environment node
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { imageTeamWhere, playbookTeamWhere, rawActiveCustomerScope, type TeamSession } from "../team-scope";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

afterAll(async () => { await prisma.$disconnect(); });

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("hides archived tickets and billing data until the customer is restored", async () => {
  assertDisposableTestDatabase();
  const { getTicketById } = await import("@/lib/ticket/service");
  const { getCostEntry, deleteCostBudget } = await import("@/lib/cost/service");
  const { getCloudBillingAccount, syncCloudBillingAccount } = await import("@/lib/cost/cloud-billing/service");
  const id = randomUUID();
  const admin: TeamSession = { userId: id, roles: ["admin"], currentTeamId: null };
  try {
    await prisma.team.create({ data: { id, name: id, slug: id, deletedAt: new Date() } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.ticket.create({ data: { id, teamId: id, createdBy: id, title: id, description: id } });
    await prisma.costEntry.create({ data: { id, teamId: id, category: "other", provider: id, amount: 1, effectiveDate: new Date() } });
    await prisma.costBudget.create({ data: { id, teamId: id, category: "other", name: id, limitAmount: 1 } });
    await prisma.cloudBillingAccount.create({ data: { id, teamId: id, name: id, provider: "aws", credentialsEnc: "" } });
    expect(await getTicketById(id, admin)).toBeNull();
    expect(await getCostEntry(id, admin)).toBeNull();
    await expect(deleteCostBudget(id, admin)).rejects.toMatchObject({ status: 404 });
    await expect(syncCloudBillingAccount(id, "2026-07", admin)).rejects.toMatchObject({ status: 404 });
    expect(await prisma.cloudBillingSyncRun.count({ where: { accountId: id } })).toBe(0);
    await prisma.team.update({ where: { id }, data: { deletedAt: null } });
    expect(await getTicketById(id, admin)).toMatchObject({ id });
    expect(await getCostEntry(id, admin)).toMatchObject({ id });
    expect(await getCloudBillingAccount(id, admin)).toMatchObject({ id });
    await deleteCostBudget(id, admin);
  } finally {
    await prisma.cloudBillingAccount.deleteMany({ where: { id } });
    await prisma.costBudget.deleteMany({ where: { id } });
    await prisma.costEntry.deleteMany({ where: { id } });
    await prisma.ticket.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
  }
});

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("excludes archived images and playbooks in both global and customer scopes", async () => {
  assertDisposableTestDatabase();
  const userId = randomUUID();
  const live = randomUUID(), archived = randomUUID(), legacy = randomUUID();
  await prisma.$transaction(async tx => {
    await tx.user.create({ data: { id: userId, username: userId, passwordHash: "fixture" } });
    await tx.team.createMany({ data: [live, archived].map(id => ({ id, name: id, slug: id, deletedAt: id === archived ? new Date() : null })) });
    const ids = [live, archived, legacy];
    for (const id of ids) {
      const teamId = id === legacy ? null : id;
      await tx.imageUpload.create({ data: { id, teamId, userId, filename: id, storageKey: id, mimeType: "image/png", sizeBytes: 1 } });
      await tx.playbook.create({ data: { id, teamId, name: id, triggerType: "cron", triggerConfig: {}, steps: [] } });
    }
    const global: TeamSession = { userId, roles: ["admin"], currentTeamId: null };
    for (const [session, visible] of [[global, [live, legacy]], [{ ...global, currentTeamId: archived }, []], [{ ...global, currentTeamId: live }, [live]]] as const) {
      const expected = [...visible].sort();
      const images = await tx.imageUpload.findMany({ where: { id: { in: ids }, ...imageTeamWhere(session) }, select: { id: true } });
      const playbooks = await tx.playbook.findMany({ where: { id: { in: ids }, ...playbookTeamWhere(session) }, select: { id: true } });
      const raw = await tx.$queryRaw<Array<{ id: string }>>`SELECT i.id FROM image_uploads i
        WHERE i."userId" = ${userId} AND ${rawActiveCustomerScope(session, Prisma.sql`i."teamId"`)}`;
      for (const rows of [images, playbooks, raw]) expect(rows.map(row => row.id).sort()).toEqual(expected);
    }
    await tx.playbook.deleteMany({ where: { id: { in: ids } } });
    await tx.user.delete({ where: { id: userId } });
    await tx.team.deleteMany({ where: { id: { in: [live, archived] } } });
  });
});
