// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

import { addChannelToPlatformRules, platformRuleChannels } from "../rule-channels";

/** Counts and changes every platform rule of the database: runs alone (databaseWideTests in vitest.config.ts). Real PostgreSQL. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("platform rules and a channel set up after them", () => {
	const prefix = `rule-channels-${randomUUID()}`;
	const platform = { userId: `${prefix}-admin`, username: "admin", roles: ["admin"], permissions: ["team:manage", "notification:manage"], currentTeamId: null, mustChangePassword: false } as unknown as SessionPayload;
	const customer = { ...platform, userId: `${prefix}-member`, roles: [], permissions: ["notification:manage"], currentTeamId: prefix } as SessionPayload;
	const keys = ["wechat.enabled", "wechat.key"];
	let settingsBefore: Array<{ key: string; value: string }> = [];
	const rule = (name: string, over: { teamId?: string; enabled?: boolean; notifyChannels?: string[] } = {}) => ({
		id: `${prefix}-${name}`, name: `${prefix} ${name}`, metric: "cpu_usage", operator: "gte", threshold: 90, teamId: null, notifyChannels: ["in_app"], ...over,
	});
	const channels = async () => Object.fromEntries((await prisma.alertRule.findMany({ where: { id: { startsWith: prefix } } })).map((row) => [row.id.slice(prefix.length + 1), row.notifyChannels]));

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.create({ data: { id: prefix, name: prefix, slug: prefix } });
		settingsBefore = await prisma.setting.findMany({ where: { key: { in: keys } }, select: { key: true, value: true } });
		await prisma.setting.deleteMany({ where: { key: { in: keys } } });
		await prisma.alertRule.createMany({ data: [
			rule("plain"), rule("paused", { enabled: false }), rule("already", { notifyChannels: ["wechat", "in_app"] }), rule("customers", { teamId: prefix }),
		] });
	});

	afterAll(async () => {
		await prisma.alertRule.deleteMany({ where: { id: { startsWith: prefix } } });
		await prisma.setting.deleteMany({ where: { key: { in: keys } } });
		if (settingsBefore.length) await prisma.setting.createMany({ data: settingsBefore });
		await prisma.team.deleteMany({ where: { id: prefix } });
	});

	it("counts nothing and adds nothing for a channel that is not set up", async () => {
		expect((await platformRuleChannels(platform)).some(({ channel }) => channel === "wechat")).toBe(false);
		await expect(addChannelToPlatformRules("wechat", platform)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
		expect((await channels()).plain).toEqual(["in_app"]);
	});

	it("adds it to every platform rule that lacks it, paused ones too, and to no customer's", async () => {
		await prisma.setting.createMany({ data: [{ key: "wechat.enabled", value: "true" }, { key: "wechat.key", value: "enc:not-opened-here" }] });
		const before = (await platformRuleChannels(platform)).find(({ channel }) => channel === "wechat")!;
		expect(before.using).toBeLessThan(before.rules);
		const changed = await addChannelToPlatformRules("wechat", platform);
		expect(changed.map(({ id }) => id)).toEqual(expect.arrayContaining([`${prefix}-plain`, `${prefix}-paused`]));
		expect(await channels()).toEqual({ plain: ["in_app", "wechat"], paused: ["in_app", "wechat"], already: ["wechat", "in_app"], customers: ["in_app"] });
		const after = (await platformRuleChannels(platform)).find(({ channel }) => channel === "wechat")!;
		expect(after.using).toBe(after.rules);
		expect(await addChannelToPlatformRules("wechat", platform)).toEqual([]);
		await prisma.alertRule.updateMany({ where: { teamId: null, id: { not: { startsWith: prefix } } }, data: { notifyChannels: ["in_app"] } });
	});

	it("is the platform administrators' to see and to do", async () => {
		expect(await platformRuleChannels(customer)).toEqual([]);
		await expect(addChannelToPlatformRules("wechat", customer)).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
