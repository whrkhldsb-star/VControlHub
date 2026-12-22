// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { removeUnusedConversations } from "../conversation-retention";
import { createConversation } from "../service-crud";

const DAY = 86_400_000;

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("removing conversations nobody asked anything in", () => {
	const id = randomUUID();
	const session = { userId: id, roles: ["admin" as const], currentTeamId: id };
	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.create({ data: { id, name: id, slug: id } });
		await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
		await prisma.aiProvider.create({ data: { id, name: id, apiKey: "", createdBy: id } });
	});
	afterAll(async () => {
		await prisma.aiConversation.deleteMany({ where: { createdBy: id } });
		await prisma.user.deleteMany({ where: { id } });
		await prisma.team.deleteMany({ where: { id } });
	});

	it("removes those a week old and keeps every one that was used, named or set up", async () => {
		const start = async (data: Record<string, unknown> = {}, ageDays = 8) => {
			const { id: conversationId } = await createConversation({ providerId: id, model: "fixture" }, session);
			await prisma.aiConversation.update({ where: { id: conversationId }, data: { ...data, updatedAt: new Date(Date.now() - ageDays * DAY) } });
			return conversationId;
		};
		const gone = [await start(), await start({ title: "新对话" }), await start({ systemPrompt: "  " })];
		const kept = [await start({}, 6), await start({ title: "排查磁盘" }), await start({ systemPrompt: "只用中文回答" }), await start({ pinnedServerIds: ["srv"] })];
		const asked = await start();
		await prisma.aiMessage.create({ data: { conversationId: asked, role: "user", content: "question" } });
		await prisma.aiConversation.update({ where: { id: asked }, data: { updatedAt: new Date(Date.now() - 8 * DAY) } });

		expect(await removeUnusedConversations()).toBeGreaterThanOrEqual(gone.length);
		const left = await prisma.aiConversation.findMany({ where: { createdBy: id }, select: { id: true } });
		expect(left.map((row) => row.id).sort()).toEqual([...kept, asked].sort());
	});

	it("keeps one whose first message is being written, and the message with it", async () => {
		const { id: conversationId } = await createConversation({ providerId: id, model: "fixture" }, session);
		await prisma.aiConversation.update({ where: { id: conversationId }, data: { updatedAt: new Date(Date.now() - 8 * DAY) } });
		await prisma.$transaction(async (tx) => {
			await tx.aiMessage.create({ data: { conversationId, role: "user", content: "question" } });
			// The message is not committed yet, so only its lock on the conversation speaks for it.
			await removeUnusedConversations();
		});
		expect(await prisma.aiMessage.count({ where: { conversationId } })).toBe(1);
	});
});
