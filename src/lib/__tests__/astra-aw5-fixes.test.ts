/** AW5 regressions. Set RUN_DATABASE_INTEGRATION_TESTS=1 and DATABASE_URL to a disposable *_test database. */
import { createHmac, randomUUID } from "node:crypto";
import { createElement as h } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import type { JobEvent } from "@/lib/job/events";
import type { PublicNodeDetailResponse } from "@/lib/public-status/types";
import { prisma } from "@/lib/db";
import * as notices from "@/lib/notification/service";
import { getVisibleNotificationForPush } from "@/lib/notification/inbox";
import { appTimeZoneDateKey, shiftAppTimeZoneDay, zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { browserT } from "@/lib/i18n/browser-translations";

const io = vi.hoisted(() => ({ webhook: vi.fn(), email: vi.fn(), network: vi.fn(), permission: vi.fn(), session: vi.fn() }));
vi.mock("@/lib/security/webhook-url", async load => ({ ...await load<typeof import("@/lib/security/webhook-url")>(), fetchWebhookSafely: io.webhook }));
vi.mock("@/lib/notification/email", async load => ({ ...await load<typeof import("@/lib/notification/email")>(), sendAlertEmail: io.email }));
vi.mock("@/lib/monitoring/local-network", () => ({ readLocalNetworkDeviceStats: io.network }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: io.permission }));
vi.mock("@/lib/auth/api-session", async load => ({ ...await load<typeof import("@/lib/auth/api-session")>(), requireApiSession: io.session }));
vi.mock("@/lib/ws/notification-ws", () => ({ pushNotification: vi.fn(), pushUnreadCount: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => "/status", useSearchParams: () => null }));

// The favorites panel works before an SSH connection, and does not need a terminal emulator or a network peer.
vi.mock("@xterm/xterm", () => ({ Terminal: class {
	options = {}; textarea = document.createElement("textarea");
	loadAddon() {} open(parent: HTMLElement) { parent.append(this.textarea); }
	attachCustomKeyEventHandler() {} onData() {} dispose() {} focus() {}
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@/components/ssh-terminal-connection", () => ({ createSshTerminalConnection: () => ({ start() {}, dispose() {}, resize() {} }) }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("AW5 · PostgreSQL", () => {
	const prefix = `aw5-${randomUUID().slice(0, 8)}-`;
	const key = (s: string) => prefix + s;
	const team = key("team"), other = key("other"), user = key("user"), peer = key("peer"), host = key("server"), foreign = key("foreign");
	const session: SessionPayload = { userId: user, username: user, roles: [], currentTeamId: team, mustChangePassword: false,
		permissions: ["server:read", "storage:read", "docker:manage", "command:read", "ticket:read"] };
	const admin: SessionPayload = { ...session, roles: ["admin"], currentTeamId: null, permissions: undefined };
	const ruleData = { name: prefix, metric: "cpu_usage", operator: "gte", threshold: 80, serverIds: [], notifyChannels: [] };
	const webhookUrl = "https://example.invalid/fixture";
	const creds = { webhookSecret: "inbound-fixture" };
	const conn = (name: string, createOnInbound = true) => prisma.itsmConnection.create({ data: { name: key(name), provider: "generic_webhook", direction: "inbound", teamId: team, enabled: true, credentialsEnc: JSON.stringify(creds), config: { createOnInbound } } });
	async function inbound(id: string, json: Record<string, unknown>, resolveSystemUserId = async () => user) {
		const { handleInboundWebhook } = await import("@/lib/itsm/service-inbound");
		const rawBody = JSON.stringify(json);
		return handleInboundWebhook({ connectionId: id, rawBody, json, signatureHeader: `sha256=${createHmac("sha256", creds.webhookSecret).update(rawBody).digest("hex")}`, resolveSystemUserId });
	}
	const ticket = () => prisma.ticket.create({ data: { teamId: team, createdBy: peer, title: prefix, description: "fixture" } });
	const job = (type: string, teamId: string | null = team) => ({ type, teamId, title: prefix, payload: {}, createdBy: user });
	const runAlert = async (id: string, channels: string[], options?: { teamId?: string; onCallUserIds?: string[]; silenceWindows?: string[] }) => {
		const { openOrRefreshAlertIncident } = await import("@/lib/alert/incidents");
		return openOrRefreshAlertIncident({ ruleId: id, ruleName: prefix, serverId: null, serverName: "fixture", metric: ruleData.metric,
			operator: ruleData.operator, threshold: 80, value: 90, title: "fixture", message: "fixture", notifyChannels: channels, webhookUrl, ...options });
	};
	const owned = { startsWith: prefix };
	const settingKeys: string[] = [];
	let ready = false;
	beforeAll(async () => {
		const db = new URL(process.env.DATABASE_URL!);
		if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(db.hostname) || !/test|audit|_ci/.test(db.pathname)) throw new Error("AW5 requires a disposable loopback test database");
		ready = true;
		await prisma.team.createMany({ data: [team, other].map(id => ({ id, name: id, slug: id })) });
		await prisma.identityTemplate.create({ data: { id: key("template"), name: prefix, permissions: session.permissions! } });
		await prisma.user.createMany({ data: [user, peer].map(id => ({ id, username: id, passwordHash: "unused", mustChangePassword: false })) });
		await prisma.teamMember.createMany({ data: [user, peer].map(userId => ({ teamId: team, userId, identityTemplateId: key("template") })) });
		await prisma.server.createMany({ data: [[host, team], [foreign, other]].map(([id, teamId]) => ({ id, teamId, name: id!, host: "example.invalid", username: "fixture" })) });
	});
	afterAll(async () => {
		if (!ready) return;
		await prisma.job.deleteMany({ where: { title: owned } });
		await prisma.announcement.deleteMany({ where: { title: owned } });
		await prisma.alertRule.deleteMany({ where: { name: owned } });
		await prisma.quickService.deleteMany({ where: { slug: owned } });
		await prisma.itsmConnection.deleteMany({ where: { name: owned } });
		await prisma.costEntry.deleteMany({ where: { teamId: { in: [team, other] } } });
		await prisma.costBudget.deleteMany({ where: { teamId: team } });
		await prisma.cloudBillingAccount.deleteMany({ where: { teamId: team } });
		await prisma.ticket.deleteMany({ where: { teamId: team } });
		await prisma.storageNode.deleteMany({ where: { teamId: team } });
		await prisma.auditLog.deleteMany({ where: { actorId: user } });
		await prisma.server.deleteMany({ where: { id: owned } });
		await prisma.user.deleteMany({ where: { id: owned } });
		await prisma.identityTemplate.deleteMany({ where: { id: owned } });
		await prisma.team.deleteMany({ where: { id: owned } });
		await prisma.setting.deleteMany({ where: { key: { in: settingKeys } } });
		await prisma.$disconnect();
	});

	it("S5A-P1-1 · both stale publication paths roll back all rows and audit", async () => {
		const { saveAuditedPublication } = await import("@/app/api/admin/public-status/mutations");
		const { applyNodeBatch } = await import("@/lib/public-status/nodes-admin");
		const values = { expectedTeamId: team, displayName: "fixture", published: true, tags: [], groupName: null, region: null, note: null, sortOrder: 0, maintenance: false };
		await expect(saveAuditedPublication(foreign, values, user)).rejects.toMatchObject({ status: 409 });
		for (const action of ["publish", "publish_named"] as const) await expect(applyNodeBatch({ action, serverIds: [host, foreign], expectedOwners: { [foreign]: team, [host]: team } }, user)).rejects.toMatchObject({ status: 409 });
		expect(await prisma.publicStatusNode.count({ where: { serverId: { in: [host, foreign] } } })).toBe(0);
		expect(await prisma.auditLog.count({ where: { actorId: user } })).toBe(0);
	});

	it("S5A-P1-2 · a denied target is neither listed nor tested; no delivery", async () => {
		const { listAlertRules, testAlertRule } = await import("@/lib/alert/service");
		const rule = await prisma.alertRule.create({ data: { ...ruleData, teamId: team, serverIds: [host], notifyChannels: ["webhook"], webhookUrl } });
		await prisma.userServerAccess.create({ data: { userId: user, serverId: host, canRead: false } });
		try {
			io.webhook.mockClear();
			expect((await listAlertRules(session)).some(r => r.id === rule.id)).toBe(false);
			await expect(testAlertRule(rule.id, session)).rejects.toMatchObject({ status: 404 });
			expect(io.webhook).not.toHaveBeenCalled();
		} finally { await prisma.userServerAccess.deleteMany({ where: { userId: user, serverId: host } }); }
	});

	it("S5A-P2-1 · recovery during webhook delivery prevents the next fired channel", async () => {
		const channels = ["webhook", "email"];
		const rule = await prisma.alertRule.create({ data: { ...ruleData, notifyChannels: channels, webhookUrl } });
		io.email.mockClear();
		io.webhook.mockImplementationOnce(async () => {
			await prisma.alertIncident.updateMany({ where: { ruleId: rule.id }, data: { status: "RESOLVED", resolvedAt: new Date(), pendingNotifyChannels: [] } });
			return { ok: true, response: { ok: true } };
		});
		expect((await runAlert(rule.id, channels)).deliveredChannels).toEqual(["webhook"]);
		expect(io.email).not.toHaveBeenCalled();
	});

	it("S5A-P2-2 · a partial inbox fan-out retries the missing recipient exactly once", async () => {
		const channels = ["in_app"], opt = { teamId: team, onCallUserIds: [user, peer] };
		const rule = await prisma.alertRule.create({ data: { ...ruleData, ...opt, notifyChannels: channels } });
		const insert = notices.createNotificationOnce;
		const stub = vi.spyOn(notices, "createNotificationOnce").mockImplementation((data, id, claim) => data.userId === peer ? Promise.reject(new Error("temporary fixture failure")) : insert(data, id, claim));
		const result = await runAlert(rule.id, channels, opt);
		const where = { actionUrl: `/alert-rules?incident=${result.incidentId}` };
		expect(await prisma.notification.findMany({ where })).toMatchObject([{ userId: user }]);
		expect(await prisma.alertIncident.findUnique({ where: { id: result.incidentId! } })).toMatchObject({ pendingNotifyChannels: channels, nextNotifyAt: expect.any(Date) });
		stub.mockRestore();
		await prisma.alertIncident.update({ where: { id: result.incidentId! }, data: { nextNotifyAt: new Date(0) } });
		await runAlert(rule.id, channels, opt);
		expect((await prisma.notification.findMany({ where })).map(r => r.userId).sort()).toEqual([user, peer].sort());
		expect(await prisma.alertIncident.findUnique({ where: { id: result.incidentId! } })).toMatchObject({ pendingNotifyChannels: [], nextNotifyAt: null });
	});

	it("S5A-P2-3 · a silence boundary defers only unsent channels and resumes afterwards", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(zonedDateTimeToDate("2026-05-25T21:59:59"));
		const channels = ["webhook", "email"], opt = { silenceWindows: ["22:00-23:00"] };
		const rule = await prisma.alertRule.create({ data: { ...ruleData, ...opt, notifyChannels: channels, webhookUrl } });
		io.email.mockReset().mockResolvedValue({ accepted: ["fixture"], rejected: [] });
		io.webhook.mockReset().mockImplementationOnce(async () => { vi.setSystemTime(zonedDateTimeToDate("2026-05-25T22:00:01")); return { ok: true, response: { ok: true } }; });
		const first = await runAlert(rule.id, channels, opt);
		expect(await prisma.alertIncident.findUnique({ where: { id: first.incidentId! } })).toMatchObject({ pendingNotifyChannels: ["email"], nextNotifyAt: expect.any(Date) });
		expect(io.email).not.toHaveBeenCalled();
		vi.setSystemTime(zonedDateTimeToDate("2026-05-25T23:01"));
		await runAlert(rule.id, channels, opt);
		expect(io.email).toHaveBeenCalledTimes(1);
		expect(io.webhook).toHaveBeenCalledTimes(1);
	});

	it("S5A-P2-4 · only one concurrent creator takes the 200th slot", async () => {
		const { createAlertRule } = await import("@/lib/alert/service");
		await prisma.alertRule.createMany({ data: Array.from({ length: 199 }, () => ({ ...ruleData, teamId: other })) });
		const writes = await Promise.allSettled(Array.from({ length: 4 }, () => createAlertRule(ruleData, { ...admin, currentTeamId: other })));
		expect(writes.filter(r => r.status === "fulfilled")).toHaveLength(1);
		expect(await prisma.alertRule.count({ where: { teamId: other } })).toBe(200);
	});

	it("S5A-P2-5 · generic ticket mutations require a signed-body ID, then deduplicate", async () => {
		const c = await conn("dedup");
		const body = { type: "ticket.create", title: key("once") };
		for (const locale of ["zh", "en"] as const) {
			const message = browserT("backend.itsm.signedEventIdRequired", locale);
			expect(message).not.toContain("backend.");
			await expect(withApiCopyLocale(locale, () => inbound(c.id, body))).rejects.toMatchObject({ status: 400, message });
		}
		expect(await prisma.ticket.count({ where: { title: body.title } })).toBe(0);
		for (let i = 0; i < 2; i++) await inbound(c.id, { ...body, id: "stable" });
		expect(await prisma.ticket.count({ where: { title: body.title } })).toBe(1);
	});

	it("S5A-P2-6 · a connection rotated or disabled after verification cannot mutate tickets", async () => {
		for (const data of [{ enabled: false }, { credentialsEnc: JSON.stringify({ webhookSecret: "rotated" }) }]) {
			const c = await conn("race");
			await expect(inbound(c.id, { type: "ticket.create", id: "race", title: key("blocked") }, async () => {
				await prisma.itsmConnection.update({ where: { id: c.id }, data }); return user;
			})).rejects.toMatchObject({ status: 409 });
			expect(await prisma.itsmConnection.findUnique({ where: { id: c.id } })).toMatchObject({ lastInboundAt: null });
		}
		expect(await prisma.ticket.count({ where: { title: key("blocked") } })).toBe(0);
	});

	it("S5A-P2-7 · partial config edits preserve disabled inbound ticket creation", async () => {
		const c = await conn("partial", false);
		const { updateItsmConnection } = await import("@/lib/itsm/service-connections");
		await updateItsmConnection(c.id, { config: { defaultCategory: "support" } }, session);
		expect(await inbound(c.id, { id: "after-edit", title: key("no-create") })).toMatchObject({ ticketId: null });
		expect(await prisma.ticket.count({ where: { title: key("no-create") } })).toBe(0);
	});

	it("S5A-P2-8 · only participants see history; both views cap it at the newest 200", async () => {
		const { getTicketById } = await import("@/lib/ticket/service");
		const { getTicketTimeline } = await import("@/lib/ticket/timeline");
		const t = await ticket();
		await prisma.ticketComment.createMany({ data: Array.from({ length: 202 }, (_, i) => ({ ticketId: t.id, authorId: peer, body: `note-${i}`, createdAt: new Date(i * 1000) })) });
		expect(await getTicketById(t.id, session)).toBeNull();
		await expect(getTicketTimeline(t.id, session)).rejects.toMatchObject({ status: 404 });
		const participant = { ...session, userId: peer };
		const detail = await getTicketById(t.id, participant);
		expect(detail?.comments.map(c => c.body)).toEqual(Array.from({ length: 200 }, (_, i) => `note-${i + 2}`));
		expect((await getTicketTimeline(t.id, participant)).events.filter(e => e.type === "ticket.comment")).toHaveLength(200);
	});

	it("S5A-P2-9 · all-customer links must have the same owner as the locked ticket", async () => {
		const { linkTicketServer, linkTicketCommand } = await import("@/lib/ticket/timeline");
		const t = await ticket(), args = { ticketId: t.id, session: admin };
		const command = await prisma.commandRequest.create({ data: { teamId: other, requesterId: peer, initiatedByType: "USER", title: "fixture", command: "fixture" } });
		await expect(linkTicketServer({ ...args, serverId: foreign })).rejects.toMatchObject({ status: 400 });
		await expect(linkTicketCommand({ ...args, commandRequestId: command.id })).rejects.toMatchObject({ status: 400 });
		expect(await prisma.ticketEscalation.count({ where: { ticketId: t.id } })).toBe(0);
		await expect(linkTicketServer({ ...args, serverId: host })).resolves.toMatchObject({ relatedServerId: host });
	});

	it("S5A-P2-10 · customer traffic refresh does not sample or persist hub counters", async () => {
		const { GET } = await import("@/app/api/traffic/summary/route");
		io.permission.mockResolvedValue({ session }); io.network.mockReset();
		const response = await GET(new Request("http://localhost/api/traffic/summary") as Parameters<typeof GET>[0]);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ currentServer: { interfaces: [], primaryInterface: null } });
		expect(io.network).not.toHaveBeenCalled();
	});

	it("S5A-P2-12 · transfer and sync move future charges with their adjustments, preserving history", async () => {
		const { transferMonthlyCost, syncServerMonthlyCosts } = await import("@/lib/cost/service-entries");
		const server = await prisma.server.create({ data: { id: key("billed"), teamId: team, name: prefix, host: "example.invalid", username: "fixture", costAutoSync: true, costCurrency: "CNY", costMonthlyAmount: 10 } });
		const month = appTimeZoneDateKey().slice(0, 7) + "-01";
		const pairs: string[][] = [];
		for (const offset of [-1, 0, 1]) {
			const date = new Date(month); date.setUTCMonth(date.getUTCMonth() + offset);
			const line = { teamId: team, provider: prefix, category: "vps", effectiveDate: date };
			const charge = await prisma.costEntry.create({ data: { ...line, amount: 10, sourceType: "server_monthly", sourceRef: server.id } });
			const credit = await prisma.costEntry.create({ data: { ...line, amount: -1, tags: [`adjustment-for:${charge.id}`] } });
			pairs.push([charge.id, credit.id]);
		}
		await prisma.$transaction(async tx => {
			await tx.server.update({ where: { id: server.id }, data: { teamId: other } });
			await transferMonthlyCost(tx, server.id, month.slice(0, 7), other);
		});
		const count = (ids: string[], teamId: string) => prisma.costEntry.count({ where: { id: { in: ids }, teamId } });
		expect(await count(pairs[0]!, team)).toBe(2);
		expect(await count(pairs.slice(1).flat(), other)).toBe(4);
		await prisma.costEntry.updateMany({ where: { id: { in: pairs[2] } }, data: { teamId: team } });
		const next = new Date(month); next.setUTCMonth(next.getUTCMonth() + 1);
		await syncServerMonthlyCosts(next.toISOString().slice(0, 7), { ...admin, currentTeamId: other });
		expect(await count(pairs[2]!, other)).toBe(2);
		expect(await count(pairs[0]!, team)).toBe(2);
	});

	it("S5A-P2-13 · midnight closes the app day; a backdated edit and delete refresh its total", async () => {
		const { refreshChangedDays } = await import("@/lib/cost/snapshot-worker");
		const { createCostEntry, updateCostEntry, deleteCostEntry } = await import("@/lib/cost/service-entries");
		const day = "1989-02-09", where = { snapshotDate: new Date(day) };
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(zonedDateTimeToDate(day + "T23:59:59"));
		settingKeys.push("cost.snapshot.dirty." + day);
		const entry = await createCostEntry({ category: "other", amount: "5.00", currency: "CNY", effectiveDate: day, provider: prefix }, null, session);
		try {
			await refreshChangedDays();
			expect(await prisma.costSnapshot.findUnique({ where })).toBeNull();
			vi.setSystemTime(shiftAppTimeZoneDay(new Date(), 1));
			await refreshChangedDays();
			const total = async () => (await prisma.costSnapshot.findUniqueOrThrow({ where })).totalAmount.toFixed(2);
			expect(await total()).toBe("5.00");
			await updateCostEntry(entry.id, { amount: "7.40" }, session); await refreshChangedDays();
			expect(await total()).toBe("7.40");
			await deleteCostEntry(entry.id, session); await refreshChangedDays();
			expect(await total()).toBe("0.00");
		} finally { await prisma.costSnapshot.deleteMany({ where }); }
	});

	it("S5A-P2-14 · more than 30 covered failures do not starve an actionable checkpoint", async () => {
		const { recoverFailedSnapshotDays, COST_SNAPSHOT_JOB_TYPE } = await import("@/lib/cost/snapshot-worker");
		const now = new Date("1988-03-01"), old = new Date("1988-02-01"), base = { ...job(COST_SNAPSHOT_JOB_TYPE), updatedAt: old, createdAt: old };
		await prisma.job.createMany({ data: Array.from({ length: 35 }, (_, i) => {
			const targetDay = new Date(Date.UTC(1988, 0, i + 1)).toISOString().slice(0, 10);
			return (["FAILED", "COMPLETED"] as const).map(status => ({ ...base, status, payload: { targetDay } }));
		}).flat() });
		const result = { step: "saved", day: "1988-02-06" };
		const stranded = await prisma.job.create({ data: { ...base, status: "CANCELLED", result, payload: { targetDay: result.day } } });
		await prisma.$transaction(tx => recoverFailedSnapshotDays(tx, now, "1988-02-29", old));
		expect(await prisma.job.findUnique({ where: { id: stranded.id } })).toMatchObject({ status: "PENDING", attempts: 0, result });
		expect(await prisma.job.count({ where: { title: prefix, type: COST_SNAPSHOT_JOB_TYPE, status: "FAILED" } })).toBe(35);
	});

	it("S5A-P2-15 · only charges matching the budget's owner and category contribute", async () => {
		const { listCostBudgets } = await import("@/lib/cost/service-budgets");
		const now = new Date("2088-03-09"), entry = { effectiveDate: now, provider: prefix, category: "bandwidth", currency: "EUR", amount: 10 };
		const b = await prisma.costBudget.create({ data: { teamId: team, name: prefix, category: entry.category, currency: "EUR", limitAmount: 100 } });
		await prisma.costEntry.createMany({ data: [{ ...entry, teamId: team }, { ...entry, currency: "USD", teamId: other, amount: 999 }, { ...entry, category: "vps", teamId: team, amount: 777 }] });
		expect((await listCostBudgets(now, session)).find(r => r.id === b.id)).toMatchObject({ usageAmount: "10.00", otherCurrencyUsage: [] });
	});

	it("S5A-P2-16 · only proven legacy duplicates offer a confirmed retry", async () => {
		const { CsvDuplicateConfirmationRequired, syncCloudBillingAccount } = await import("@/lib/cost/cloud-billing/service");
		const day = "2088-07-01", month = day.slice(0, 7), header = "date,amount,product,external_id";
		const csv = [header, `${day},7,vm,explicit`, `${day},2,vm,`, `${day},3,vm,`].join("\n");
		const account = await prisma.cloudBillingAccount.create({ data: { name: prefix, provider: "generic_csv", credentialsEnc: "{}", config: { sampleCsv: csv }, teamId: team } });
		const sync = (confirm = false) => syncCloudBillingAccount(account.id, month, session, confirm);
		await sync();
		const where = { teamId: team, sourceRef: { startsWith: account.id + ":" } };
		const row = await prisma.costEntry.findFirstOrThrow({ where: { ...where, amount: 3 } });
		const duplicate = await prisma.costEntry.create({ data: { ...row, id: undefined, tags: [], sourceRef: row.sourceRef!.replace(/:2$/, ":3") } });
		await expect(sync()).rejects.toBeInstanceOf(CsvDuplicateConfirmationRequired);
		const { POST } = await import("@/app/api/cost/billing-accounts/[id]/sync/route");
		io.permission.mockResolvedValue({ session });
		const response = () => POST(new Request(`http://localhost/api/cost/billing-accounts/${account.id}/sync`, { method: "POST", body: JSON.stringify({ month }) }), { params: Promise.resolve({ id: account.id }) });
		const eligible = await response();
		expect(eligible.status).toBe(409); expect(await eligible.json()).toMatchObject({ confirmLegacyDuplicates: true });
		expect(await prisma.costEntry.count({ where })).toBe(4);
		const replaceCsv = (sampleCsv: string) => prisma.cloudBillingAccount.update({ where: { id: account.id }, data: { config: { sampleCsv } } });
		await replaceCsv(csv + `\n${day},invalid,disk,`);
		const incomplete = await response();
		expect(incomplete.status).toBe(409); expect(await incomplete.json()).not.toHaveProperty("confirmLegacyDuplicates");
		await replaceCsv(csv);
		await sync(true);
		expect(await prisma.costEntry.findUnique({ where: { id: duplicate.id } })).toBeNull();
		await prisma.costEntry.update({ where: { id: row.id }, data: { tags: [], amount: 999, sourceRef: duplicate.sourceRef } });
		const conflict = await sync().catch(error => error);
		expect(conflict).toMatchObject({ status: 409 }); expect(conflict).not.toBeInstanceOf(CsvDuplicateConfirmationRequired);
		await expect(sync(true)).rejects.toMatchObject({ status: 409 });
		await prisma.costEntry.deleteMany({ where });
		const fractions = [header, `${day},0.005,disk,A`, `${day},0.005,disk,B`];
		await replaceCsv(fractions.join("\n")); await sync();
		await replaceCsv(fractions.slice(0, 2).join("\n"));
		const fractional = await response();
		expect(fractional.status).toBe(409); expect(await fractional.json()).not.toHaveProperty("confirmLegacyDuplicates");
	});

	it("S5B-P1-1 · one recipient, current server grant, current install, one reveal, 24 hours", async () => {
		const { issueInstallReveal, consumeInstallReveal } = await import("@/lib/quick-service/install-reveal");
		const slug = key("service"), binding = { slug, userId: user, serverId: host, teamId: team };
		const notice = { accessUrl: null, credentials: [{ label: "fixture", value: key("private") }], notes: [] };
		const service = await prisma.quickService.create({ data: { slug, serverId: host, instanceKey: host, name: prefix, port: 1000, image: "fixture", containerId: "installed" } });
		const token = await issueInstallReveal(binding, "installed", notice);
		const consume = () => consumeInstallReveal(token, binding, session);
		await expect(consumeInstallReveal(token, { ...binding, userId: peer }, { ...session, userId: peer })).rejects.toMatchObject({ status: 404 });
		await prisma.userServerAccess.create({ data: { userId: user, serverId: host, canManage: false } });
		await expect(withApiCopyLocale("en", consume)).rejects.toMatchObject({ status: 404, message: "The sign-in details are unavailable: already confirmed as saved, expired, or not yours to view." });
		await prisma.userServerAccess.deleteMany({ where: { userId: user, serverId: host } });
		await prisma.quickService.update({ where: { id: service.id }, data: { containerId: "replacement" } });
		await expect(consume()).rejects.toMatchObject({ status: 404 });
		await prisma.quickService.update({ where: { id: service.id }, data: { containerId: "installed" } });
		await expect(consume()).resolves.toEqual(notice);
		await expect(consume()).rejects.toMatchObject({ status: 404 });
		const before = await prisma.setting.findMany({ where: { key: { startsWith: "quick-service.reveal." } }, select: { key: true } });
		const expired = await issueInstallReveal(binding, "installed", notice);
		const record = await prisma.setting.findFirstOrThrow({ where: { key: { startsWith: "quick-service.reveal.", notIn: before.map(r => r.key) } } });
		settingKeys.push(record.key); expect(record.value).not.toContain(notice.credentials[0]!.value);
		await prisma.setting.update({ where: { key: record.key }, data: { updatedAt: new Date(Date.now() - 25 * 60 * 60_000) } });
		await expect(consumeInstallReveal(expired, binding, session)).rejects.toMatchObject({ status: 404 });
		for (const messageCode of [null, "quickServiceInstalled", "quickServiceInstallFailed"]) {
			const legacy = await prisma.notification.create({ data: { teamId: team, userId: user, type: "system", title: "fixture", actionUrl: "/quick-services", messageCode,
				message: notice.credentials[0]!.value, messageParams: { error: notice.credentials[0]!.value, name: "fixture" } } });
			for (const read of [(await notices.listUserNotifications(session)).find(r => r.id === legacy.id), await getVisibleNotificationForPush(user, legacy.id)]) {
				expect(read?.id).toBe(legacy.id); expect(JSON.stringify(read)).not.toContain(notice.credentials[0]!.value);
			}
		}
	});

	it("S5B-P1-2 · approval alone gets no notice; legacy inbox and socket recheck body ownership", async () => {
		const privateTitle = key("command-text");
		const req = await prisma.commandRequest.create({ data: { teamId: team, requesterId: peer, title: privateTitle, command: privateTitle, initiatedByType: "USER" } });
		const permissions = (values: string[]) => prisma.identityTemplate.update({ where: { id: key("template") }, data: { permissions: values } });
		try {
			await permissions(["command:approve"]); await notices.notifyCommandPending(peer, privateTitle, team, req.id);
			const where = { userId: user, type: "command_pending", actionUrl: `/requests?requestId=${req.id}` };
			expect(await prisma.notification.count({ where })).toBe(0);
			await permissions(["command:read", "command:approve"]); await notices.notifyCommandPending(peer, privateTitle, team, req.id);
			const stored = await prisma.notification.findFirstOrThrow({ where });
			expect(stored.messageParams).toMatchObject({ requestId: req.id }); expect(JSON.stringify(stored)).not.toContain(privateTitle);
			await prisma.notification.update({ where: { id: stored.id }, data: { title: privateTitle, message: privateTitle, messageCode: null, messageParams: { title: privateTitle } } });
			await permissions(["command:read"]);
			const projected = async () => [(await notices.listUserNotifications(session)).find(r => r.id === stored.id), await getVisibleNotificationForPush(user, stored.id)];
			for (const item of await projected()) { expect(item?.id).toBe(stored.id); expect(JSON.stringify(item)).not.toContain(privateTitle); }
			await prisma.commandRequest.update({ where: { id: req.id }, data: { requesterId: user } });
			for (const item of await projected()) expect(item?.messageParams).toMatchObject({ title: privateTitle });
			await prisma.commandRequest.update({ where: { id: req.id }, data: { origin: "DEPLOYMENT_ROLLBACK" } });
			for (const item of await projected()) expect(JSON.stringify(item)).not.toContain(privateTitle);
		} finally { await permissions(session.permissions!); }
	});

	it("S5B-P2-1 · each historical file result must still have readable source and destination", async () => {
		const { projectFileOperationEvents } = await import("@/lib/files/operation-job");
		const drive = await prisma.storageNode.create({ data: { name: prefix, basePath: "/data", driver: "LOCAL", teamId: team } });
		const file = await prisma.fileEntry.create({ data: { name: "a", storageNodeId: drive.id, relativePath: "source/a", entryType: "FILE" } });
		const item = { id: file.id, state: "success", name: "source/a", path: "out/a" };
		const event: JobEvent = { id: prefix, jobId: prefix, type: "completed", level: "info", message: "done", workerId: null, createdAt: new Date(), payload: { items: [{ ...item, error: "unbound-path" }] } };
		const read = async () => (await projectFileOperationEvents([event], session))[0]!.payload;
		expect(await read()).toEqual({ items: [item] });
		const grant = await prisma.userStorageAccess.create({ data: { userId: user, storageNodeId: drive.id, pathPrefix: "source", canRead: true } });
		expect(await read()).toEqual({ items: [] });
		await prisma.userStorageAccess.update({ where: { id: grant.id }, data: { pathPrefix: "out" } });
		expect(await read()).toEqual({ items: [] });
	});

	it("S5B-P2-2 · dashboard failures gate command, backup and deployment; rollback text stays private", async () => {
		const { failedTaskSummary } = await import("@/lib/dashboard/attention-queries");
		const now = new Date("2088-06-01"), scope = { teamId: team, updatedAt: now, status: "FAILED" };
		const req = await prisma.commandRequest.create({ data: { ...scope, status: "FAILED", requesterId: user, title: "private", command: "private", origin: "DEPLOYMENT_ROLLBACK", initiatedByType: "USER" } });
		const template = await prisma.commandTemplate.create({ data: { name: prefix, command: "fixture", variables: [], tags: [], teamId: team } });
		const backup = await prisma.backupRecord.create({ data: { ...scope, createdBy: user, type: "fixture", filePath: prefix } });
		try {
			await prisma.deploymentRun.create({ data: { ...scope, createdBy: user, templateId: template.id, variables: {}, renderedCommand: "fixture", serverIds: [] } });
			const read = (permissions: SessionPayload["permissions"]) => failedTaskSummary({ ...session, permissions }, now);
			expect(await read([])).toMatchObject({ count: 0 });
			expect(await read(["command:read"])).toMatchObject({ count: 1, latest: { id: req.id, title: "" } });
			expect(await read(["deploy:read"])).toMatchObject({ count: 1, latest: { source: "deployment" } });
			expect(await failedTaskSummary({ ...admin, currentTeamId: team }, now)).toMatchObject({ count: 3 });
		} finally { await prisma.backupRecord.delete({ where: { id: backup.id } }); await prisma.commandTemplate.delete({ where: { id: template.id } }); }
	});

	it("S5B-P2-3 · hard-orphan cancellation scrubs credentials and keeps runnable retries intact", async () => {
		const { abandonOrphanPendingJobs } = await import("@/lib/job/maintenance-worker");
		const payload = { installNoticeCredentials: [{ value: "sensitive" }], template: { envJson: { ADMIN_PWD: "sensitive", TZ: "UTC" }, initialPassword: "sensitive" } };
		const base = { ...job("quick_service.lifecycle"), payload };
		const old = await prisma.job.create({ data: { ...base, updatedAt: new Date(0), availableAt: new Date(0) } });
		const fresh = await prisma.job.create({ data: base });
		await abandonOrphanPendingJobs();
		const row = await prisma.job.findUniqueOrThrow({ where: { id: old.id } });
		expect(row.status).toBe("CANCELLED"); expect(JSON.stringify(row.payload)).not.toContain("sensitive");
		expect(await prisma.job.findUnique({ where: { id: fresh.id } })).toMatchObject({ status: "PENDING", payload });
	});

	it("S5B-P2-4 · hidden server alerts survive read, mark-all and delete attempts", async () => {
		const rule = await prisma.alertRule.create({ data: { ...ruleData, teamId: team } });
		const incident = await prisma.alertIncident.create({ data: { ruleId: rule.id, serverId: host, serverName: "fixture", fingerprint: key("mutations"), metric: "cpu_usage", operator: "gt", threshold: 80, value: 90, title: prefix, message: prefix } });
		const n = await prisma.notification.create({ data: { userId: user, teamId: team, type: "server_alert", actionUrl: `/alert-rules?incident=${incident.id}`, title: prefix, message: prefix } });
		await prisma.userServerAccess.create({ data: { userId: user, serverId: host, canRead: false } });
		try {
			expect((await notices.listUserNotifications(session)).some(row => row.id === n.id)).toBe(false);
			await expect(notices.markAsRead(n.id, session)).rejects.toMatchObject({ status: 404 });
			await notices.markAllAsRead(session);
			await expect(notices.deleteNotification(n.id, session)).rejects.toMatchObject({ status: 404 });
			expect(await prisma.notification.findUnique({ where: { id: n.id } })).toMatchObject({ isRead: false });
		} finally { await prisma.userServerAccess.deleteMany({ where: { userId: user, serverId: host } }); }
	});

	it("S5B-P2-6 · terminal retention gives each customer and null-owner jobs their own floor", async () => {
		const { pruneTerminalJobsByType } = await import("@/lib/job/service-maintenance");
		const type = key("prune");
		for (const [index, owner] of [null, team, other].entries()) await prisma.job.createMany({ data: [0, 1, 2].map(i => ({ ...job(type, owner), id: key(`prune-${index}-${i}`), status: "COMPLETED", completedAt: new Date(index * 1_000 + i) })) });
		expect(await pruneTerminalJobsByType({ type, statuses: ["COMPLETED"], keepLatest: 1 })).toEqual({ count: 6 });
		expect((await prisma.job.findMany({ where: { type }, orderBy: { id: "asc" } })).map(r => r.id)).toEqual([0, 1, 2].map(i => key(`prune-${i}-2`)));
	});

	it("S5B-P2-9 · grouped status totals, expired leases and per-type counts agree", async () => {
		const { getJobBacklogMetrics } = await import("@/lib/job/metrics");
		const before = await getJobBacklogMetrics(session), type = key("metrics");
		for (const status of ["RUNNING", "FAILED", "PENDING", "COMPLETED", "CANCELLED"] as const) await prisma.job.create({ data: { ...job(type), status, availableAt: new Date(0), leaseExpiresAt: new Date(0) } });
		const after = await getJobBacklogMetrics(session);
		for (const k of ["running", "failed", "pending", "completed", "cancelled", "expiredLease"] as const) expect(after[k] - before[k]).toBe(1);
		expect(after.total - before.total).toBe(5);
		expect(after.byType.find(t => t.type === type)).toEqual({ type, pending: 1, running: 1, failed: 1 });
	});

	it("S5B-P2-10 · repeated target paths aggregate once; old terminal and denied paths do not count", async () => {
		const { downloadSummary } = await import("@/lib/dashboard/download-summary");
		const acl = await import("@/lib/storage/access-control"); const batch = vi.spyOn(acl, "getStorageAccessCapabilities");
		const node = await prisma.storageNode.create({ data: { name: prefix, driver: "SFTP", basePath: "/data", serverId: host, teamId: team } });
		await prisma.userStorageAccess.create({ data: { userId: user, storageNodeId: node.id, pathPrefix: "visible", canRead: true } });
		const base = { teamId: team, serverId: host, url: "https://example.invalid", targetPath: "/data/visible", status: "COMPLETED" as const };
		await prisma.downloadTask.createMany({ data: [...Array.from({ length: 110 }, () => base), { ...base, status: "PENDING", createdAt: new Date(0), updatedAt: new Date(0) }, { ...base, targetPath: "/data/denied" }, { ...base, updatedAt: new Date(0) }] });
		expect((await downloadSummary(session)).totals).toEqual({ COMPLETED: 110, PENDING: 1 });
		expect(batch).toHaveBeenCalledTimes(1); expect(batch.mock.calls[0]![0].targets.length).toBeLessThanOrEqual(3);
	});

	it("S5B-P2-11 · archiving a customer removes its incidents, failures and backlog immediately", async () => {
		const { getJobBacklogMetrics } = await import("@/lib/job/metrics");
		const { openIncidentSummary, failedTaskSummary } = await import("@/lib/dashboard/attention-queries");
		const id = key("archived"); await prisma.team.create({ data: { id, slug: id, name: id } });
		const rule = await prisma.alertRule.create({ data: { ...ruleData, teamId: id } });
		await prisma.alertIncident.create({ data: { ruleId: rule.id, serverName: prefix, metric: "cpu_usage", operator: "gt", threshold: 80, value: 90, title: prefix, message: prefix, fingerprint: key("archived-incident") } });
		await prisma.job.create({ data: { ...job(key("archived-job"), id), status: "FAILED" } });
		const now = new Date();
		const counts = async () => [(await openIncidentSummary(admin)).count, (await failedTaskSummary(admin, now)).count, (await getJobBacklogMetrics(admin)).total];
		const before = await counts(); await prisma.team.update({ where: { id }, data: { deletedAt: now } });
		expect(await counts()).toEqual(before.map(n => n - 1));
	});

	it("S5B-P2-12 · the health feed includes only published, active urgent/warning notices", async () => {
		const { GET } = await import("@/app/api/announcements/route");
		io.session.mockResolvedValue(admin);
		const base = { title: prefix, body: "fixture", level: "warning", startsAt: new Date(0), published: true };
		await prisma.announcement.createMany({ data: [base, { ...base, level: "urgent" }, { ...base, level: "info" }, { ...base, published: false }, { ...base, expiresAt: new Date(1) }, { ...base, startsAt: new Date("2099-01-01") }] });
		const res = await GET(new Request("http://localhost/api/announcements?view=health"));
		expect(res.status).toBe(200);
		const { announcements } = await res.json();
		expect(announcements.filter((a: { title: string }) => a.title === prefix).map((a: { level: string }) => a.level).sort()).toEqual(["urgent", "warning"]);
	});
});

describe("AW5 · browser state", () => {
	it("S5A-P2-11 · a history 404 unmounts previously visible node metrics", async () => {
		const { PublicNodeClient } = await import("@/app/status/nodes/[publicId]/public-node-client");
		const { ThemeProvider } = await import("@/lib/theme/provider");
		let withdraw!: (response: Response) => void;
		const fetcher = vi.fn(() => new Promise<Response>(resolve => { withdraw = resolve; }));
		vi.stubGlobal("fetch", fetcher);
		const generatedAt = new Date().toISOString();
		const initial: PublicNodeDetailResponse = { generatedAt, uptimeDays: null, availability: null,
			site: { title: "Fixture", description: "", announcement: "", defaultView: "cards", refreshSeconds: 15, accent: "default", metrics: ["cpu"], showPlatformStatus: false },
			node: { id: "cccccccccccc", name: "Withdrawn host", status: "online", region: null, countryCode: null, group: null, tags: [], note: null,
				offlineReason: null, metricsStale: false, heartbeatAt: null, metricsAt: generatedAt, checkedAt: generatedAt, reportIntervalSeconds: 60, billing: null, system: null, metrics: { cpu: { usage: 67, cores: 4 } } } };
		render(h(ThemeProvider, { children: h(PublicNodeClient, { initial, initialRange: "24h", signedIn: false, preview: false }) }));
		expect(screen.getByRole("heading", { name: "Withdrawn host" })).toBeVisible();
		expect(screen.getByText(/67(?:\.0)?%/)).toBeVisible();
		await waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/history?"), expect.anything()));
		await act(async () => withdraw(new Response("{}", { status: 404 })));
		expect(await screen.findByRole("alert")).toHaveTextContent("publicStatus.nodeGone");
		expect(screen.queryByText(/Withdrawn host|67(?:\.0)?%/)).toBeNull();
	});

	it("S5B-P2-5 · SSH favorites follow the account and selected customer, ignoring origin-wide history", async () => {
		const { SshTerminalPanel } = await import("@/components/ssh-terminal-panel");
		const identity = document.documentElement.dataset;
		const panel = () => h(SshTerminalPanel, { serverId: "test", serverName: "fixture", host: "example.invalid", visible: true, onClose: vi.fn() });
		localStorage.setItem("ssh-favorite-commands", JSON.stringify(["legacy command"]));
		identity.preferencesUser = "alpha"; identity.preferencesTeam = "customer";
		try {
			const view = render(panel());
			fireEvent.click(screen.getByRole("button", { name: "sshTerminalModal.panelToggle" }));
			expect(screen.queryByText("legacy command")).toBeNull();
			fireEvent.change(screen.getByLabelText("sshTerminalModal.favoritesLabel"), { target: { value: "alpha favorite" } });
			fireEvent.click(screen.getByRole("button", { name: "sshTerminalModal.favoritesAdd" }));
			expect(await screen.findByText("alpha favorite")).toBeVisible();
			for (const [userId, teamId] of [["beta", "customer"], ["alpha", "other"], ["alpha", ""]]) {
				identity.preferencesUser = userId; identity.preferencesTeam = teamId; view.rerender(panel());
				expect(screen.queryByText("alpha favorite")).toBeNull();
			}
			identity.preferencesUser = "alpha"; identity.preferencesTeam = "customer"; view.rerender(panel());
			expect(screen.getByText("alpha favorite")).toBeVisible();
		} finally { delete identity.preferencesUser; delete identity.preferencesTeam; localStorage.clear(); }
	});

	it("S5B-P2-8 · hiding then restoring a desktop invalidates a pending clipboard stream", async () => {
		const { RemoteDesktopPanel } = await import("@/components/remote-desktop-panel");
		const { instruction } = await import("@/lib/rdp/protocol");
		const sockets: Socket[] = [];
		class Socket {
			static OPEN = 1; readyState = 1; send = vi.fn(); close = vi.fn();
			onopen?: () => void; onmessage?: (e: { data: string }) => void;
			constructor() { sockets.push(this); }
		}
		vi.stubGlobal("WebSocket", Socket);
		vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(new Proxy({}, { get: () => vi.fn() }) as CanvasRenderingContext2D);
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ token: "fixture", path: "/rdp" })));
		const panel = (visible: boolean) => h(RemoteDesktopPanel, { visible, serverId: "fixture", serverName: "win", host: "example.invalid", onClose: vi.fn() });
		const view = render(panel(true));
		await waitFor(() => expect(sockets[0]?.onmessage).toBeTypeOf("function"));
		const socket = sockets[0]!;
		const send = (data: string) => act(() => socket.onmessage?.({ data }));
		act(() => socket.onopen?.()); send(instruction("", "uuid") + instruction("sync", "1"));
		const begin = (id: string) => send(instruction("clipboard", id, "text/plain") + instruction("blob", id, btoa("fixture")));
		begin("1"); view.rerender(panel(false)); view.rerender(panel(true)); send(instruction("end", "1"));
		begin("2"); fireEvent(window, new Event("blur")); send(instruction("end", "2"));
		expect(writeText).not.toHaveBeenCalled();
		begin("3"); send(instruction("end", "3"));
		expect(writeText).toHaveBeenCalledExactlyOnceWith("fixture");
	});

	it("S5B-P2-13 · the first capacity request uses configured defaults; only a user selection overrides the horizon", async () => {
		const { CapacityForecastPanel } = await import("@/app/health/capacity-forecast-panel");
		const fetcher = vi.fn((url: string) => Promise.resolve(Response.json({ servers: [], summary: { horizonDays: url.includes("?") ? 30 : 21,
			windowHours: 240, serverCount: 0, forecastable: 0, insufficientData: 0, worstRisk: "ok", byRisk: { critical: 0, warning: 0 } } })));
		vi.stubGlobal("fetch", fetcher); render(h(CapacityForecastPanel));
		await waitFor(() => expect(screen.getByRole("combobox")).toHaveValue("21"));
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/health/capacity"]);
		fireEvent.change(screen.getByRole("combobox"), { target: { value: "30" } });
		await waitFor(() => expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/health/capacity", "/api/health/capacity?horizonDays=30"]));
	});
});
