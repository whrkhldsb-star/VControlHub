// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { browserT } from "@/lib/i18n/browser-translations";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { localizeNotification } from "../message";
import { getVisibleNotificationForPush } from "../inbox";
import { listUserNotifications, notifyCommandResult } from "../service";

vi.mock("@/lib/notification/publisher", () => ({ pushUnreadCount: vi.fn(), pushNotification: vi.fn() }));

const en = (key: string, vars?: Record<string, string | number>) => browserT(key, "en", vars);

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("how a command is announced to the person it was filed for (PostgreSQL)", () => {
	const userId = `release-${randomUUID()}`;
	const session = { userId, currentTeamId: userId, roles: [], permissions: ["command:read" as const] };
	const title = (release: string) => `${release} · AI 助手：执行命令`;

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.$transaction(async tx => {
			await tx.team.create({ data: { id: userId, name: userId, slug: userId } });
			await tx.identityTemplate.create({ data: { id: userId, name: userId, permissions: ["command:read"] } });
			await tx.user.create({ data: { id: userId, username: userId, passwordHash: "test", status: "ACTIVE", mustChangePassword: false } });
			await tx.teamMember.create({ data: { userId, teamId: userId, identityTemplateId: userId } });
			await tx.commandRequest.createMany({ data: ["自动执行", "本人确认", "审核人批准", "策略放行"].map((release, index) => ({
				id: `${userId}-${index}`, title: title(release), command: "uptime", requesterId: userId, teamId: userId,
				initiatedByType: "ASSISTANT" as const, origin: "AI_CHAT" as const, status: "APPROVED" as const,
				decisionSource: ["AI_MODE_AUTO", "REQUESTER_CONFIRMED", "REVIEWER", "POLICY_DIRECT"][index],
			})) });
		});
	});
	afterAll(async () => {
		await prisma.notification.deleteMany({ where: { userId } });
		await prisma.commandRequest.deleteMany({ where: { requesterId: userId } });
		await prisma.user.deleteMany({ where: { id: userId } });
		await prisma.identityTemplate.deleteMany({ where: { id: userId } });
		await prisma.team.deleteMany({ where: { id: userId } });
		await prisma.$disconnect();
	});

	it("says of a result that the AI ran the command by itself, in the list, the push and English", async () => {
		const stored = [
			await notifyCommandResult(userId, "", "completed", userId, `${userId}-0`, true),
			await notifyCommandResult(userId, "", "failed", userId, `${userId}-0`, true),
			await notifyCommandResult(userId, "", "completed", userId, `${userId}-1`),
		];
		expect(stored.map(row => [row.type, row.messageCode])).toEqual([
			["command_completed", "commandAutoCompleted"], ["command_failed", "commandAutoFailed"], ["command_completed", "commandCompleted"],
		]);
		const listed = new Map((await listUserNotifications(session)).map(row => [row.id, row]));
		expect(stored.map(row => listed.get(row.id)!).map(row => [row.title, row.message])).toEqual([
			["AI 自动执行的命令已完成", "AI 自动执行了命令“自动执行 · AI 助手：执行命令”，没有经过人工审批，执行成功。"],
			["AI 自动执行的命令失败", "AI 自动执行了命令“自动执行 · AI 助手：执行命令”，没有经过人工审批，执行失败。"],
			["命令执行完成", "命令“本人确认 · AI 助手：执行命令”执行成功。"],
		]);
		expect(await getVisibleNotificationForPush(userId, stored[0]!.id)).toMatchObject({ messageCode: "commandAutoCompleted" });
		expect(localizeNotification(listed.get(stored[0]!.id)!, en).message)
			.toBe("The AI ran command “自动执行 · AI 助手：执行命令” by itself, without a person's approval. It succeeded.");
	});

	/** As releases up to 0.2.1 stored them: how a command was released, besides its result. */
	const storedRelease = (messageCode: string, index: number) => prisma.notification.create({ data: {
		userId, teamId: userId, type: "command_approved", title: "x", message: "x", messageCode,
		messageParams: { requestId: `${userId}-${index}` }, actionUrl: `/requests?requestId=${userId}-${index}`,
	} });

	it("[U6-15] says an automatic release, a requester's confirmation and a reviewer's approval apart, in the list, the push and English", async () => {
		const stored = [
			await storedRelease("commandAutoSubmitted", 0),
			await storedRelease("commandConfirmed", 1),
			await notifyCommandResult(userId, "", "approved", userId, `${userId}-2`),
		];
		expect(stored.map(row => [row.type, row.messageCode])).toEqual([
			["command_approved", "commandAutoSubmitted"], ["command_approved", "commandConfirmed"], ["command_approved", "commandApproved"],
		]);

		const listed = new Map((await listUserNotifications(session)).map(row => [row.id, row]));
		const shown = stored.map(row => listed.get(row.id)!);
		expect(shown.map(row => [row.title, row.message])).toEqual([
			["命令已自动下发", "命令“自动执行 · AI 助手：执行命令”已自动下发，没有经过人工审批，即将执行。"],
			["命令已确认", "你已确认命令“本人确认 · AI 助手：执行命令”，即将执行。"],
			["命令已批准", "命令“审核人批准 · AI 助手：执行命令”已批准，即将执行。"],
		]);
		expect(await getVisibleNotificationForPush(userId, stored[0]!.id)).toMatchObject({ title: "命令已自动下发", messageCode: "commandAutoSubmitted" });
		expect(localizeNotification(shown[0]!, en)).toEqual({
			title: "Command submitted automatically",
			message: "Command “自动执行 · AI 助手：执行命令” was submitted automatically, without a person's approval, and will execute shortly.",
		});
		expect(localizeNotification(shown[1]!, en).title).toBe("Command confirmed");
	});

	it("says a release nobody decided on was submitted, in the list, the push and English", async () => {
		const row = await storedRelease("commandSubmitted", 3);
		const shown = (await listUserNotifications(session)).find(listed => listed.id === row.id)!;
		expect([shown.title, shown.message]).toEqual(["命令已提交", "命令“策略放行 · AI 助手：执行命令”已提交，即将执行。"]);
		expect(await getVisibleNotificationForPush(userId, row.id)).toMatchObject({ title: "命令已提交", messageCode: "commandSubmitted" });
		expect(localizeNotification(shown, en)).toEqual({
			title: "Command submitted",
			message: "Command “策略放行 · AI 助手：执行命令” has been submitted and will execute shortly.",
		});
	});

	it("reads a stored code that does not belong to the notification's type as the type's own", async () => {
		const row = await prisma.notification.create({ data: {
			userId, teamId: userId, type: "command_approved", title: "x", message: "x",
			messageCode: "commandCancelled", messageParams: { requestId: `${userId}-2` }, actionUrl: `/requests?requestId=${userId}-2`,
		} });
		expect(await getVisibleNotificationForPush(userId, row.id)).toMatchObject({ title: "命令已批准", messageCode: "commandApproved" });
	});
});
