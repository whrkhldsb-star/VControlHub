// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222010100_ai_cards_linked_to_a_command_of_another_customer";

/**
 * Cards from before the link column named their command only in their result. The hub now reads the column alone; the
 * migration links a card where no reader can show it to that command's reviewers (the command is in another
 * customer), and leaves the rest unlinked, shown as a card whose command is gone.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("AI cards that named their command only in their result (PostgreSQL)", () => {
  const prefix = "w5a-link-" + randomUUID();
  let conversationId = "";
  let messageId = "";

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id: prefix, name: prefix, slug: prefix } });
    await prisma.aiProvider.create({ data: { id: prefix, name: prefix, apiKey: "", createdBy: prefix } });
    conversationId = (await prisma.aiConversation.create({ data: { providerId: prefix, model: "fixture", createdBy: prefix, teamId: prefix } })).id;
    messageId = (await prisma.aiMessage.create({ data: { conversationId, role: "assistant", content: "" } })).id;
  });
  afterAll(async () => {
    await prisma.aiConversation.deleteMany({ where: { createdBy: prefix } });
    await prisma.commandRequest.deleteMany({ where: { requesterId: prefix } });
    await prisma.aiProvider.deleteMany({ where: { id: prefix } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  const command = (suffix: string, teamId: string | null, idempotencyKey: string | null = null) => prisma.commandRequest.create({ data: {
    id: prefix + suffix, title: suffix, command: "uptime", teamId, requesterId: prefix, initiatedByType: "ASSISTANT", origin: "AI_CHAT", idempotencyKey, status: "COMPLETED",
  } });
  const card = (suffix: string, teamId: string | null, receipt: string, commandRequestId: string | null = null) => prisma.aiHostedAction.create({ data: {
    id: prefix + suffix, conversationId, messageId, toolCallId: "call" + suffix, actionType: "create_automation_task", actionName: suffix,
    teamId, requesterId: prefix, params: "{}", status: "COMPLETED", effectiveRisk: "medium", commandRequestId,
    result: JSON.stringify({ kind: "command_request", commandRequestId: receipt, requiresApproval: false }),
  } });
  const links = async () => Object.fromEntries((await prisma.aiHostedAction.findMany({
    where: { conversationId }, select: { id: true, commandRequestId: true },
  })).map((row) => [row.id.slice(prefix.length), row.commandRequestId?.slice(prefix.length) ?? null]));

  it("links a card to its command in another customer only, and leaves the rest without a command", async () => {
    // A card proposed before cards recorded their customer, whose command was filed in the customer it targeted.
    await command("-elsewhere", prefix, `ai-automation:${prefix}-unstamped`);
    await card("-unstamped", null, prefix + "-elsewhere");
    // A command in the card's own customer that does not name the card: linking would show the card to its reviewers.
    await command("-unnamed", prefix);
    await card("-own-customer", prefix, prefix + "-unnamed");
    await card("-gone", prefix, prefix + "-deleted");
    await command("-linked", prefix);
    await card("-current", prefix, prefix + "-linked", prefix + "-linked");

    const scope = { ai_hosted_actions: `"conversationId" = '${conversationId}'` };
    await applyMigrationSql(MIGRATION, scope);

    const expected = { "-unstamped": "-elsewhere", "-own-customer": null, "-gone": null, "-current": "-linked" };
    expect(await links()).toEqual(expected);
    await applyMigrationSql(MIGRATION, scope);
    expect(await links()).toEqual(expected);
  });
});
