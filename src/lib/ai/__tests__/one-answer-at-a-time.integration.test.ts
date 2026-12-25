// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { finishChatGeneration, releaseAbandonedGenerations } from "../chat-generation";
import { claimContinuationGeneration, createMessage } from "../chat-messages";
import { removeOrphanUserMessage } from "../chat-stream-response";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a conversation being answered (PostgreSQL)", () => {
  const owner = randomUUID();
  let id: string;
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: owner, username: owner, passwordHash: "unused" } });
    await prisma.aiProvider.create({ data: { id: owner, name: owner, apiKey: "", createdBy: owner } });
  });
  beforeEach(async () => {
    id = (await prisma.aiConversation.create({ data: { createdBy: owner, providerId: owner, model: "m" } })).id;
  });
  const ask = async () => {
    const { updatedAt } = await prisma.aiConversation.findUniqueOrThrow({ where: { id } });
    return createMessage({ conversationId: id, role: "user", content: "?", expectedUpdatedAt: updatedAt });
  };

  it("takes one question at a time, and the next once the answer is finished", async () => {
    const question = await ask();
    expect(question).toMatchObject({ generationLease: expect.any(String), toolCallId: null, toolCalls: "[]" });
    await expect(ask()).rejects.toMatchObject({ status: 409 });
    await finishChatGeneration(id, question.id, undefined, question.generationLease!);
    const next = await ask();
    // The answer to the first question ends late: it does not free the conversation of the second.
    await finishChatGeneration(id, question.id, undefined, question.generationLease!);
    await expect(ask()).rejects.toMatchObject({ status: 409 });
    expect(next.generationLease).not.toBe(question.generationLease);
  });

  it("keeps a continuation when the first attempt releases or deletes the same question late", async () => {
    const question = await ask();
    await finishChatGeneration(id, question.id, undefined, question.generationLease!);
    const { updatedAt } = await prisma.aiConversation.findUniqueOrThrow({ where: { id } });
    const resumed = await claimContinuationGeneration({ conversationId: id, expectedUpdatedAt: updatedAt });
    await finishChatGeneration(id, question.id, undefined, question.generationLease!);
    await removeOrphanUserMessage(question.id, id, question.generationLease!);
    expect(await prisma.aiMessage.findUniqueOrThrow({ where: { id: question.id } }))
      .toMatchObject({ generationLease: resumed.leaseToken, toolCallId: null });
    await expect(ask()).rejects.toMatchObject({ status: 409 });
  });

  it("takes questions again after a restart that cut the answer off", async () => {
    await ask();
    await expect(ask()).rejects.toMatchObject({ status: 409 });
    expect(await releaseAbandonedGenerations()).toBeGreaterThan(0);
    await expect(ask()).resolves.toMatchObject({ content: "?" });
  });
});
