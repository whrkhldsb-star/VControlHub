// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { confirmHostedAction, createHostedAction } from "../hosted-service";
import { getToolByName } from "../hosted-tools";
import { createConversation, getConversationById } from "../service-crud";

const BEFORE_RECORDED = "20261222010300_ai_cards_before_recorded_effective_risk";
const REQUIRED = "20261222010400_ai_cards_require_effective_risk";

/**
 * Cards proposed before the authorizing risk level was recorded were shown at their tool's own level while approval
 * read nothing. The migration stores that level, so a critical card needs the acknowledgement like any other.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("AI cards proposed before their authorizing risk was recorded (PostgreSQL)", () => {
  const id = "w5a-risk-" + randomUUID();
  const session = { userId: id, roles: ["admin" as const], currentTeamId: id };
  const scope = { ai_hosted_actions: `"requesterId" = '${id}'` };
  const requireRisk = () => prisma.$executeRawUnsafe(`ALTER TABLE "ai_hosted_actions" ALTER COLUMN "effectiveRisk" SET NOT NULL`);
  const stored = async (cardId: string) => (await prisma.aiHostedAction.findUniqueOrThrow({ where: { id: cardId } })).effectiveRisk;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.aiProvider.create({ data: { id, name: id, apiKey: "", createdBy: id } });
    await prisma.scheduledTask.create({ data: { id, teamId: id, name: id, cronExpression: "* * * * *", command: "fixture", serverIds: [] } });
  });
  afterAll(async () => {
    await prisma.aiConversation.deleteMany({ where: { createdBy: id } });
    // A run that failed half-way leaves the column as the releases before the level was recorded had it.
    await requireRisk();
    await prisma.scheduledTask.deleteMany({ where: { id } });
    await prisma.aiProvider.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("gives them their tool's level, so a critical one needs the acknowledgement, then refuses a card without one", async () => {
    const conversation = await createConversation({ providerId: id, model: "fixture", hostingEnabled: true }, session);
    const message = await prisma.aiMessage.create({ data: { conversationId: conversation.id, role: "assistant", content: "" } });
    const propose = (toolCallId: string) => createHostedAction({ conversationId: conversation.id, messageId: message.id, userId: id, session,
      toolCallId, tool: getToolByName("manage_cron")!, args: { action: "pause", taskId: id } });
    const legacy = await propose("legacy");
    const current = await propose("current");
    // The column as those releases left it, and the card they wrote: no authorizing level, the tool's own one critical.
    await prisma.$executeRawUnsafe(`ALTER TABLE "ai_hosted_actions" ALTER COLUMN "effectiveRisk" DROP NOT NULL`);
    await prisma.$executeRaw`UPDATE ai_hosted_actions SET "effectiveRisk" = NULL, "riskLevel" = 'critical' WHERE id = ${legacy.id}`;
    const currentRisk = await stored(current.id);

    await applyMigrationSql(BEFORE_RECORDED, scope);
    await applyMigrationSql(REQUIRED);

    expect(await stored(legacy.id)).toBe("critical");
    expect(await stored(current.id)).toBe(currentRisk);
    const cards = (await getConversationById(conversation.id, session)).messages.flatMap((row) => row.hostedActions);
    expect(cards.find((card) => card.id === legacy.id)).toMatchObject({ riskLevel: "critical", effectiveRisk: "critical" });
    await expect(confirmHostedAction(legacy.id, session)).rejects.toThrow(t("backend.ai.criticalAckRequired"));
    expect((await prisma.scheduledTask.findUniqueOrThrow({ where: { id } })).status).toBe("ACTIVE");
    await confirmHostedAction(legacy.id, session, { acknowledgeCritical: true });
    expect((await prisma.scheduledTask.findUniqueOrThrow({ where: { id } })).status).toBe("PAUSED");
    await expect(prisma.$executeRaw`UPDATE ai_hosted_actions SET "effectiveRisk" = NULL WHERE id = ${current.id}`)
      .rejects.toThrow(/effectiveRisk/);

    await applyMigrationSql(BEFORE_RECORDED, scope);
    await applyMigrationSql(REQUIRED);
    expect([await stored(legacy.id), await stored(current.id)]).toEqual(["critical", currentRisk]);
  });
});
