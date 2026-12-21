// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222010200_ai_cards_rejected_before_their_completion_time";

/**
 * Releases before 2026-12-01 left a rejected card without a completion time and its reply to the maintenance sweep.
 * The sweep no longer looks for such cards; the migration completes each one as the sweep did.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("AI cards rejected before rejection recorded its completion (PostgreSQL)", () => {
  const prefix = "w5a-rejected-" + randomUUID();
  const start = new Date(Date.UTC(2026, 10, 1));
  let conversationId = "";

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id: prefix, name: prefix, slug: prefix } });
    await prisma.aiProvider.create({ data: { id: prefix, name: prefix, apiKey: "", createdBy: prefix } });
    conversationId = (await prisma.aiConversation.create({ data: { providerId: prefix, model: "fixture", createdBy: prefix, teamId: prefix } })).id;
  });
  afterAll(async () => {
    await prisma.aiConversation.deleteMany({ where: { createdBy: prefix } });
    await prisma.aiProvider.deleteMany({ where: { id: prefix } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  const card = (suffix: string, messageId: string, toolCallId: string | null, completedAt: Date | null) => prisma.aiHostedAction.create({ data: {
    id: prefix + suffix, conversationId, messageId, toolCallId, actionType: "restart_service", actionName: suffix, teamId: prefix,
    requesterId: prefix, params: "{}", status: "REJECTED", errorMessage: `rejected ${suffix}`, effectiveRisk: "medium", completedAt,
  } });
  const replies = async () => (await prisma.aiMessage.findMany({
    where: { conversationId, role: "tool" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, content: true, createdAt: true },
  })).map((row) => ({ ...row, id: row.id.slice(prefix.length) }));

  it("completes them and writes the rejection as their reply, in place or at the end", async () => {
    const assistant = await prisma.aiMessage.create({ data: { conversationId, role: "assistant", content: "", createdAt: start } });
    await card("-placeholder", assistant.id, "call_a", null);
    await card("-no-reply", assistant.id, "call_b", null);
    await card("-page", assistant.id, null, null);
    await card("-settled", assistant.id, "call_d", start);
    await prisma.aiMessage.createMany({ data: [
      { id: prefix + "-placeholder", conversationId, role: "tool", toolCallId: "call_a", createdAt: new Date(start.getTime() + 1000),
        content: JSON.stringify({ actionId: prefix + "-placeholder", status: "PENDING_APPROVAL", pendingApproval: true }) },
      { id: prefix + "-settled", conversationId, role: "tool", toolCallId: "call_d", createdAt: new Date(start.getTime() + 2000),
        content: JSON.stringify({ actionId: prefix + "-settled", success: false, status: "REJECTED", error: "rejected -settled" }) },
    ] });

    const scope = { ai_hosted_actions: `"conversationId" = '${conversationId}'`, ai_messages: `"conversationId" = '${conversationId}'` };
    await applyMigrationSql(MIGRATION, scope);

    const cards = await prisma.aiHostedAction.findMany({ where: { conversationId }, select: { id: true, completedAt: true } });
    expect(cards.every((row) => row.completedAt !== null)).toBe(true);
    expect(cards.find((row) => row.id === prefix + "-settled")?.completedAt).toEqual(start);
    const rejection = (suffix: string) => JSON.stringify({ actionId: prefix + suffix, success: false, status: "REJECTED", error: `rejected ${suffix}` });
    const after = await replies();
    expect(after.map(({ id, content }) => ({ id, content }))).toEqual([
      { id: "-placeholder", content: rejection("-placeholder") },
      { id: "-settled", content: rejection("-settled") },
      { id: "-no-reply", content: rejection("-no-reply") },
    ]);
    expect(after[0]!.createdAt).toEqual(new Date(start.getTime() + 1000));

    await applyMigrationSql(MIGRATION, scope);
    expect(await replies()).toEqual(after);
  });
});
