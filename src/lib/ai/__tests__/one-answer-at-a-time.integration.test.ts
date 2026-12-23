// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { finishChatGeneration, releaseAbandonedGenerations } from "../chat-generation";
import { createMessage } from "../service-runtime";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a conversation being answered (PostgreSQL)", () => {
  const id = `one-answer-${randomUUID().slice(0, 8)}`;
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.aiProvider.create({ data: { id, name: id, apiKey: "", createdBy: id } });
    await prisma.aiConversation.create({ data: { id, createdBy: id, title: id, providerId: id, model: "m" } });
  });
  afterAll(async () => {
    await prisma.aiConversation.deleteMany({ where: { id } });
    await prisma.aiProvider.deleteMany({ where: { id } });
    await prisma.user.delete({ where: { id } });
    await prisma.$disconnect();
  });
  const ask = async () => {
    const { updatedAt } = await prisma.aiConversation.findUniqueOrThrow({ where: { id } });
    return createMessage({ conversationId: id, role: "user", content: "?", expectedUpdatedAt: updatedAt });
  };

  it("takes one question at a time, and the next once the answer is finished", async () => {
    const question = await ask();
    await expect(ask()).rejects.toMatchObject({ status: 409 });
    await finishChatGeneration(id, question.id, undefined, question.toolCallId!);
    const next = await ask();
    // The answer to the first question ends late: it does not free the conversation of the second.
    await finishChatGeneration(id, question.id, undefined, question.toolCallId!);
    await expect(ask()).rejects.toMatchObject({ status: 409 });
    expect(next.toolCallId).not.toBe(question.toolCallId);
  });

  it("takes questions again after a restart that cut the answer off", async () => {
    await expect(ask()).rejects.toMatchObject({ status: 409 });
    expect(await releaseAbandonedGenerations()).toBeGreaterThan(0);
    await expect(ask()).resolves.toMatchObject({ content: "?" });
  });
});
