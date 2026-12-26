// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { finishChatGeneration, releaseAbandonedGenerations, withChatGeneration } from "../chat-generation";
import { renewChatGeneration } from "../chat-lease";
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
    expect(await renewChatGeneration(question.id, question.generationLease!)).toEqual({ count: 0 });
    expect(await prisma.aiMessage.findUniqueOrThrow({ where: { id: question.id } }))
      .toMatchObject({ generationLease: resumed.leaseToken, toolCallId: null });
    await expect(ask()).rejects.toMatchObject({ status: 409 });
  });

  it("keeps a live answer on another replica at startup and renews only its owner's claim", async () => {
    const question = await ask();
    const token = question.generationLease!;
    const deadline = new Date(Date.now() + 45_000);
    await prisma.aiMessage.update({ where: { id: question.id }, data: { generationExpiresAt: deadline } });
    expect(await releaseAbandonedGenerations()).toBe(0);
    expect(await renewChatGeneration(question.id, "another-owner")).toEqual({ count: 0 });
    expect(await renewChatGeneration(question.id, token)).toEqual({ count: 1 });
    const renewed = await prisma.aiMessage.findUniqueOrThrow({ where: { id: question.id } });
    expect(renewed.generationExpiresAt!.getTime()).toBeGreaterThan(deadline.getTime());
    await withChatGeneration(id, question.id, async () => undefined, token);
    await expect(ask()).rejects.toMatchObject({ status: 409 });
  });

  it.each([true, false])("fences an expired owner and allows a takeover (startup sweep %s)", async sweep => {
    const question = await ask();
    const token = question.generationLease!;
    await prisma.aiMessage.update({ where: { id: question.id }, data: { generationExpiresAt: new Date(0) } });
    expect(await renewChatGeneration(question.id, token)).toEqual({ count: 0 });
    await expect(withChatGeneration(id, question.id, async () => undefined, token)).rejects.toMatchObject({ status: 409 });
    await finishChatGeneration(id, question.id, "late answer", token);
    expect((await prisma.aiMessage.findUniqueOrThrow({ where: { id: question.id } })).generationLease).toBe(token);
    if (sweep) expect(await releaseAbandonedGenerations()).toBe(1);
    await expect(ask()).resolves.toMatchObject({ content: "?" });
    await finishChatGeneration(id, question.id, undefined, token);
    await expect(ask()).rejects.toMatchObject({ status: 409 });
  });

  it("allows old writers their original lifetime during a rolling upgrade", async () => {
    const question = await ask();
    const changeToken = (started: number) => prisma.aiMessage.update({
      where: { id: question.id }, data: { generationLease: `${started}:${randomUUID()}`, generationExpiresAt: null },
    });
    await changeToken(Date.now());
    await releaseAbandonedGenerations();
    await expect(ask()).rejects.toMatchObject({ status: 409 });
    await changeToken(Date.now() - 91 * 60_000);
    await expect(ask()).resolves.toMatchObject({ content: "?" });
  });
});
