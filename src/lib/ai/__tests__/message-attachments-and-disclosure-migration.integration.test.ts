// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { historyDisclosureDependencies } from "../chat-disclosure";
import { createMessage } from "../chat-messages";
import { emptyDisclosureDependencies, encodeAssistantDisclosure } from "../hosted-disclosure";
import { createConversation, getConversationById } from "../service-crud";
import { serializeConversation } from "../service-serialize";

const migration = "20261225010000_ai_message_lease_attachments_and_disclosure";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("stored questions and reply sources (PostgreSQL)", () => {
  const id = randomUUID();
  const session = { userId: id, currentTeamId: id, roles: [], permissions: ["ai:chat" as const] };
  const open = () => createConversation({ providerId: id, model: "fixture" }, session);
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.aiProvider.create({ data: { id, name: id, apiKey: "", createdBy: id } });
  });

  it("copies only question metadata, keeps the old writer's fields and lets a new answer take the conversation", async () => {
    const { id: conversationId, updatedAt } = await open();
    const attachments = { version: 1 as const, textLength: 3, ranges: [{ name: "readme", start: 4, end: 7 }], localFiles: 1 };
    const toolCalls = JSON.stringify(attachments);
    const imageUrls = '["https://example.test/image"]';
    const toolCallId = `ai:generating:${Date.now()}:${randomUUID()}`;
    const question = { conversationId, content: "ask abc", role: "user" };
    const old = await prisma.aiMessage.create({ data: { ...question, toolCallId, toolCalls, imageUrls } });
    const broken = await prisma.aiMessage.create({ data: { ...question, toolCalls: "{invalid" } });
    const tool = await prisma.aiMessage.create({ data: { ...question, role: "tool", toolCallId: "call", toolCalls } });
    await applyMigrationSql(migration);
    const current = await createMessage({ ...question, expectedUpdatedAt: updatedAt, attachments });
    expect(current).toMatchObject({ attachments, generationLease: expect.any(String), toolCallId: null, toolCalls: "[]" });
    await applyMigrationSql(migration);

    const stored = (id: string) => prisma.aiMessage.findUniqueOrThrow({ where: { id } });
    expect(await stored(old.id)).toMatchObject({ attachments, imageUrls, toolCallId, toolCalls, generationLease: null, disclosure: null });
    expect(await stored(broken.id)).toMatchObject({ attachments: null, toolCalls: "{invalid" });
    expect(await stored(tool.id)).toMatchObject({ attachments: null, toolCallId: "call" });
    expect(await stored(current.id)).toEqual(current);
    const page = serializeConversation(await getConversationById(conversationId, session));
    for (const { id } of [old, current]) {
      const row = page.messages.find(message => message.id === id)!;
      expect(row).toMatchObject({ attachments, toolCallId: null, toolCalls: "[]" });
      expect(row).not.toHaveProperty("generationLease");
      expect(row).not.toHaveProperty("generationExpiresAt");
    }
    expect(page.messages.find(message => message.id === old.id)?.imageUrls).toBe(imageUrls);
  });

  it("checks copied and new replies against the same live grants and keeps unreadable sources conservative", async () => {
    const { id: conversationId } = await open();
    const kb = await prisma.knowledgeBase.create({ data: { teamId: id, name: "source" } });
    const deps = { ...emptyDisclosureDependencies(), knowledgeBases: [kb.id] };
    const free = encodeAssistantDisclosure(emptyDisclosureDependencies());
    const answer = { conversationId, role: "assistant", content: "quoted text" };
    const samples = [
      { kind: "protected", imageUrls: JSON.stringify({ disclosure: { v: 1, a: [], s: [], k: [kb.id] } }), disclosure: encodeAssistantDisclosure(deps) },
      { kind: "independent", imageUrls: free, disclosure: free },
      { kind: "missing", imageUrls: "[]", disclosure: null },
      { kind: "malformed", imageUrls: "{", disclosure: "{" },
      { kind: "incomplete", imageUrls: '{"disclosure":{"v":1}}', disclosure: '{"disclosure":{"v":1}}' },
    ];
    await prisma.aiMessage.createMany({ data: samples.flatMap(({ kind, imageUrls, disclosure }) => [
      { ...answer, id: `old-${kind}`, imageUrls },
      { ...answer, id: `new-${kind}`, disclosure },
    ]) });
    await applyMigrationSql(migration);
    for (const { kind, imageUrls, disclosure } of samples) {
      const row = await prisma.aiMessage.findUniqueOrThrow({ where: { id: `old-${kind}` } });
      expect(row).toMatchObject({ disclosure, imageUrls });
    }
    // Stale data in the rollback copy must never override the authoritative sources, even on a second run.
    await prisma.aiMessage.update({ where: { id: "old-protected" }, data: { imageUrls: free } });
    await applyMigrationSql(migration);
    await prisma.aiMessage.update({ where: { id: "new-missing" }, data: { imageUrls: free } });
    const history = await getConversationById(conversationId, session);
    expect(history.messages).toHaveLength(samples.length * 2);
    for (const row of history.messages.filter(message => message.id.endsWith("-protected"))) {
      expect(row.content).toBe(answer.content);
      expect(historyDisclosureDependencies(history, [row])).toEqual(deps);
    }
    await prisma.knowledgeBase.update({ where: { id: kb.id }, data: { teamId: null } });
    const after = serializeConversation(await getConversationById(conversationId, session));
    for (const row of after.messages) {
      expect(row).toMatchObject({ imageUrls: "[]" });
      expect(row).not.toHaveProperty("disclosure");
      const hidden = row.id.endsWith("-protected") || row.id.endsWith("-incomplete");
      expect(row.content).toBe(hidden ? "" : answer.content);
    }
    const withoutAccess = await getConversationById(conversationId, { ...session, permissions: [] });
    for (const row of withoutAccess.messages) {
      expect(row.content).toBe(row.id.endsWith("-independent") ? answer.content : "");
    }
  });
});
