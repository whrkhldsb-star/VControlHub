// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { emptyDisclosureDependencies, encodeAssistantDisclosure } from "../hosted-disclosure";
import { createConversation, getConversationById } from "../service-crud";

const MIGRATION = "20261222010000_ai_tool_replies_keyed_by_their_card";
const REDACTED = JSON.stringify({ redacted: true, data: null });

/**
 * Releases before 2026-11-21 stored a card's tool reply under an id of its own and named the card only in the reply's
 * envelope. The history now binds a reply by its id alone; the migration gives each such reply its card's id wherever
 * that shows exactly what the history showed before, to the same viewers, and leaves the rest unbound (withheld).
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("tool replies bound only by their envelope (PostgreSQL)", () => {
  const prefix = "w5a-replies-" + randomUUID();
  const other = prefix + "-other";
  const session = { userId: prefix, roles: ["admin" as const], currentTeamId: prefix };
  const base = Date.UTC(2026, 10, 1);
  const at = (second: number) => new Date(base + second * 1000);
  const sources = encodeAssistantDisclosure(emptyDisclosureDependencies());
  let conversationId = "";

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "fixture" } });
    await prisma.team.createMany({ data: [prefix, other].map((team) => ({ id: team, name: team, slug: team })) });
    await prisma.server.createMany({ data: [
      { id: prefix + "-s1", name: "visible", host: "visible.invalid", username: "fixture", teamId: prefix },
      { id: prefix + "-s2", name: "elsewhere", host: "elsewhere.invalid", username: "fixture", teamId: other },
    ] });
    await prisma.aiProvider.create({ data: { id: prefix, name: prefix, apiKey: "", createdBy: prefix } });
  });
  afterAll(async () => {
    await prisma.aiConversation.deleteMany({ where: { createdBy: prefix } });
    await prisma.aiProvider.deleteMany({ where: { id: prefix } });
    await prisma.server.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.team.deleteMany({ where: { id: { in: [prefix, other] } } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  const message = (id: string, second: number, data: { role: string; content?: string; toolCallId?: string; imageUrls?: string; toolCalls?: string }) =>
    prisma.aiMessage.create({ data: { id: prefix + id, conversationId, createdAt: at(second), content: "", ...data } });
  const card = (id: string, messageId: string, toolCallId: string, extra: { actionType?: string; serverId?: string | null } = {}) =>
    prisma.aiHostedAction.create({ data: {
      id: prefix + id, conversationId, messageId: prefix + messageId, toolCallId, actionType: extra.actionType ?? "get_status",
      actionName: id, serverId: extra.serverId === undefined ? prefix + "-s1" : extra.serverId, teamId: prefix, requesterId: prefix,
      params: "{}", status: "COMPLETED", result: JSON.stringify({ status: "ok" }), riskLevel: "low", effectiveRisk: "low", completedAt: at(0),
    } });
  const envelope = (cardId: string, status = "COMPLETED") => JSON.stringify({ actionId: prefix + cardId, success: true, status, data: { status: "ok" } });
  const calls = (...ids: string[]) => JSON.stringify(ids.map((id) => ({ id, type: "function", function: { name: "get_status", arguments: "{}" } })));
  const stored = async () => (await prisma.aiMessage.findMany({
    where: { conversationId, role: "tool" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, createdAt: true, content: true, toolCallId: true },
  })).map((row) => ({ ...row, id: row.id.slice(prefix.length) }));
  const shown = async () => Object.fromEntries((await getConversationById(conversationId, session)).messages
    .filter((row) => row.role === "tool").map((row) => [row.id.slice(prefix.length), row.content]));

  it("re-keys a reply only where that shows the same thing to the same viewers, and leaves every other one withheld", async () => {
    conversationId = (await createConversation({ providerId: prefix, model: "fixture", hostingEnabled: true }, session)).id;
    // Turn 1: one reply per card (re-keyed), a card on another customer's server (re-keyed, still withheld), a knowledge
    // search, a card that no longer exists and a reply under another call id (all three stay unbound).
    await message("-u1", 0, { role: "user", content: "check" });
    await message("-a1", 1, { role: "assistant", imageUrls: sources, toolCalls: calls("call_x", "call_h", "call_k") });
    await card("-x", "-a1", "call_x");
    await card("-h", "-a1", "call_h", { serverId: prefix + "-s2" });
    await card("-k", "-a1", "call_k", { actionType: "search_knowledge", serverId: null });
    await message("-rx", 2, { role: "tool", toolCallId: "call_x", content: envelope("-x") });
    await message("-rh", 3, { role: "tool", toolCallId: "call_h", content: envelope("-h") });
    await message("-rk", 4, { role: "tool", toolCallId: "call_k", content: JSON.stringify({ actionId: prefix + "-k", success: false, status: "FAILED", error: "lost" }) });
    await message("-gone", 5, { role: "tool", toolCallId: "call_gone", content: envelope("-gone") });
    await message("-elsewhere", 6, { role: "tool", toolCallId: "call_other", content: envelope("-x") });
    // Turn 2: two identical copies of one reply in one turn become one, at the first one's place.
    await message("-u2", 10, { role: "user", content: "again" });
    await message("-a2", 11, { role: "assistant", imageUrls: sources, toolCalls: calls("call_y") });
    await card("-y", "-a2", "call_y");
    await message("-ry1", 12, { role: "tool", toolCallId: "call_y", content: envelope("-y") });
    await message("-ry2", 13, { role: "tool", toolCallId: "call_y", content: envelope("-y") });
    // Turns 3 and 4: a copy in a later turn (a provider that reused the call id) and a card that already has its reply.
    await message("-u3", 20, { role: "user", content: "more" });
    await message("-a3", 21, { role: "assistant", imageUrls: sources, toolCalls: calls("call_w", "call_v") });
    await card("-w", "-a3", "call_w");
    await card("-v", "-a3", "call_v");
    await message("-rw1", 22, { role: "tool", toolCallId: "call_w", content: envelope("-w") });
    await message("-v", 23, { role: "tool", toolCallId: "call_v", content: envelope("-v") });
    await message("-rv", 24, { role: "tool", toolCallId: "call_v", content: envelope("-v", "PENDING_APPROVAL") });
    await message("-u4", 30, { role: "user", content: "last" });
    await message("-a4", 31, { role: "assistant", imageUrls: sources, content: "done" });
    await message("-rw2", 32, { role: "tool", toolCallId: "call_w", content: envelope("-w") });
    const before = await stored();
    // Bound by id alone, an envelope reply is withheld even from a viewer who may see its card.
    expect((await shown())["-rx"]).toBe(REDACTED);

    const scope = { ai_messages: `"conversationId" = '${conversationId}'`, ai_hosted_actions: `"conversationId" = '${conversationId}'` };
    await applyMigrationSql(MIGRATION, scope);

    const after = await stored();
    const original = (id: string) => before.find((row) => row.id === id)!;
    const rekeyed = (from: string, to: string) => ({ ...original(from), id: to });
    expect(after).toEqual([
      rekeyed("-rx", "-x"), rekeyed("-rh", "-h"), original("-rk"), original("-gone"), original("-elsewhere"),
      rekeyed("-ry1", "-y"),
      rekeyed("-rw1", "-w"), original("-v"), original("-rv"),
      original("-rw2"),
    ]);
    expect(await shown()).toEqual({
      "-x": envelope("-x"), "-h": REDACTED, "-rk": REDACTED, "-gone": REDACTED, "-elsewhere": REDACTED,
      "-y": envelope("-y"),
      "-w": envelope("-w"), "-v": envelope("-v"), "-rv": REDACTED,
      "-rw2": REDACTED,
    });

    await applyMigrationSql(MIGRATION, scope);
    expect(await stored()).toEqual(after);
  });
});
