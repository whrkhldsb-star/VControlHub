// @vitest-environment node
/**
 * One incident opened and resolved five times within a day, against a real PostgreSQL: the platform's channels get
 * the first three openings and their recoveries (the third says it is the last), nothing after; the webhook gets
 * every opening and recovery; the row counts five openings and none of the held channels is pending.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const { webhookMock, platformSend } = vi.hoisted(() => ({ webhookMock: vi.fn(), platformSend: vi.fn() }));
vi.mock("@/lib/security/webhook-url", async (importOriginal) => ({
	...await importOriginal<typeof import("@/lib/security/webhook-url")>(),
	fetchWebhookSafely: webhookMock,
}));
vi.mock("@/lib/notification/platform-channels", () => ({ sendToPlatformChannel: platformSend }));

const { buildAlertFingerprint, openOrRefreshAlertIncident, resolveAlertIncident } = await import("../incidents");

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("an alert that keeps coming back (PostgreSQL)", () => {
	const ruleId = `repeat-${randomUUID().slice(0, 8)}`;
	const fingerprint = buildAlertFingerprint(ruleId, null, "cpu_usage");
	const notifyChannels = ["webhook", "email", "qq"];
	const base = { ruleId, ruleName: "CPU high", serverId: null, metric: "cpu_usage", notifyChannels, webhookUrl: "https://hooks.example.test/repeat" };
	const open = () => openOrRefreshAlertIncident({ ...base, serverName: "dev-box", operator: "gte", threshold: 90, value: 96, title: "CPU high", message: "opened" });
	const resolve = () => resolveAlertIncident({ ...base, title: "CPU back", message: "resolved" });

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.setting.deleteMany({ where: { key: "alerts.repeatPushLimit" } });
		await prisma.alertRule.create({ data: {
			id: ruleId, name: "CPU high", metric: "cpu_usage", operator: "gte", threshold: 90, serverIds: [], cooldownMinutes: 0,
			notifyChannels, webhookUrl: base.webhookUrl,
		} });
		webhookMock.mockResolvedValue({ ok: true, response: { ok: true, status: 200 } });
		platformSend.mockResolvedValue({ accepted: ["owner"], rejected: [] });
	});
	afterAll(async () => {
		await prisma.alertIncident.deleteMany({ where: { fingerprint } });
		await prisma.alertRule.deleteMany({ where: { id: ruleId } });
		await prisma.$disconnect();
	});

	it("pushes three openings and their recoveries, then only the webhook, and counts all five", async () => {
		for (let round = 0; round < 5; round += 1) {
			expect((await open()).fired).toBe(true);
			expect((await resolve()).resolved).toBe(true);
		}
		const pushes = platformSend.mock.calls.map(([channel, message]) => `${channel}:${(message as { message: string }).message.slice(0, 8)}`);
		// Three openings and three recoveries, each to mail and QQ.
		expect(pushes.filter((push) => push.startsWith("email:"))).toHaveLength(6);
		expect(pushes.filter((push) => push.startsWith("qq:"))).toHaveLength(6);
		const lastPushed = platformSend.mock.calls.filter(([channel, message]) => channel === "email" && (message as { message: string }).message.startsWith("opened"));
		expect(lastPushed.map(([, message]) => (message as { message: string }).message.includes("24 小时内第 3 次") || (message as { message: string }).message.includes("Opened 3 times")))
			.toEqual([false, false, true]);
		const bodies = webhookMock.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body).message as string);
		expect(bodies.filter((message) => message.startsWith("opened"))).toHaveLength(5);
		expect(bodies.filter((message) => message.startsWith("resolved"))).toHaveLength(5);

		const row = await prisma.alertIncident.findUniqueOrThrow({ where: { fingerprint } });
		expect(row.recentOpenings).toHaveLength(5);
		expect(row).toMatchObject({ pushesHeld: true, status: "RESOLVED", pendingNotifyChannels: [] });
	});
});
