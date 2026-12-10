// @vitest-environment node
/**
 * Final closeout, half 2 (FC2): regressions for the FR2 findings.
 *
 *  - FR2-P2-2  an edited budget alerts again (also on PostgreSQL, see the last suite)
 *  - FR2-P2-3  a counted share download is continued only with the signed pass
 *  - FR2-P2-4  the pre-migration snapshot switches reach the container; deploy.sh prunes
 *  - FR2-P2-5  an empty storage root does not wipe the index
 *  - FR2 minor a failed ITSM backlog read is logged
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const DATABASE = process.env.RUN_DATABASE_INTEGRATION_TESTS === "1";

const mocks = vi.hoisted(() => ({
	warn: vi.fn(),
	backlog: vi.fn(),
	prisma: {
		itsmConnection: { findMany: vi.fn(async () => []) },
		$queryRaw: vi.fn(),
	},
}));
// The database is real when the integration run asks for it, a stand-in otherwise.
vi.mock("@/lib/db", async (load) => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1" ? load() : { prisma: mocks.prisma });
vi.mock("@/lib/logging", async (load) => {
	const actual = await load<typeof import("@/lib/logging")>();
	return {
		...actual,
		createLogger: (scope: string) => ({
			...actual.createLogger(scope),
			warn: (message: string, ...rest: unknown[]) => { mocks.warn(scope, message, ...rest); },
		}),
	};
});
vi.mock("@/lib/itsm/outbox", async (load) => ({ ...await load<typeof import("@/lib/itsm/outbox")>(), listOutboundBacklog: mocks.backlog }));

const repoFile = (relative: string) => readFileSync(path.resolve(__dirname, "../../..", relative), "utf8");

beforeEach(() => {
	mocks.warn.mockClear();
});

describe("FR2-P2-2: which inbox notices may stand in for a budget alert receipt", () => {
	it("takes only notices sent after the budget was last written", async () => {
		const { legacyBudgetNoticeCutoff } = await import("@/lib/cost/budget-deliveries");
		const editedAt = new Date("2026-06-12T08:00:00.000Z");
		expect(legacyBudgetNoticeCutoff(editedAt)).toEqual({ gt: editedAt });
	});

	it("applies the same rule to the installer's backfill, for both stages", () => {
		const source = repoFile("src/lib/cost/budget-deliveries.ts");
		// One per stage: the warning and the over-limit notice.
		expect(source.match(/AND n\."createdAt" > b\."updatedAt"/g)).toHaveLength(2);
	});
});

describe("FR2-P2-3: no download is continued by address and browser name", () => {
	it("has no access-log lookup left to recognise a client by", async () => {
		const accounting = await import("@/lib/share-link/download-accounting");
		expect(Object.keys(accounting)).not.toContain("hasRecentShareDownload");
		const route = repoFile("src/app/api/share/[token]/route.ts");
		expect(route).not.toContain("hasRecentShareDownload");
		// Reaching the limit refuses every request without the pass, a Range request included.
		expect(route).toContain("if (!passCovers && shareDownloadLimitReached(share)) return limitReached();");
	});

	it("opens a file only through a pass signed for that link and that file", async () => {
		const { extendShareViewPass, readShareViewPass } = await import("@/lib/share-link/download-ticket");
		const pass = extendShareViewPass(null, { shareId: "share_1", tokenHash: "hash-a", path: "clip.mp4" }).value;
		expect(readShareViewPass(pass, "hash-a")?.covers("share_1", "clip.mp4")).toBe(true);
		expect(readShareViewPass(pass, "hash-a")?.covers("share_1", "other.mp4")).toBe(false);
		expect(readShareViewPass(pass, "hash-a")?.covers("share_2", "clip.mp4")).toBe(false);
		// Another link's token, a changed payload, or no pass at all.
		expect(readShareViewPass(pass, "hash-b")).toBeNull();
		const [payload, signature] = pass.split(".");
		const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")), shareId: "share_2" })).toString("base64url");
		expect(readShareViewPass(`${forged}.${signature}`, "hash-a")).toBeNull();
		expect(readShareViewPass(undefined, "hash-a")).toBeNull();
	});
});

describe("FR2-P2-4: pre-migration snapshot switches", () => {
	it("passes both switches into the app container next to RUN_MIGRATIONS_ON_START", () => {
		const compose = repoFile("docker-compose.yml").replace(/\r\n/g, "\n");
		const environment = compose.slice(compose.indexOf("RUN_MIGRATIONS_ON_START:"), compose.indexOf("SEED_ON_START:"));
		expect(environment).toContain("      SKIP_PRE_MIGRATE_BACKUP: ${SKIP_PRE_MIGRATE_BACKUP:-false}\n");
		expect(environment).toContain("      PRE_MIGRATE_BACKUP_KEEP: ${PRE_MIGRATE_BACKUP_KEEP:-5}\n");
	});

	it("prunes old snapshots in deploy.sh with the entrypoint's rule, after the new one is written", () => {
		const deploy = repoFile("deploy.sh");
		// .gitattributes keeps shell scripts LF on every checkout: a CR here breaks the script on the host.
		expect(deploy).not.toContain("\r");
		const dump = deploy.indexOf('"$APP_DIR/deploy/backup.sh" "$pre_migrate_dump"');
		const prune = deploy.indexOf('pre_migrate_keep="${PRE_MIGRATE_BACKUP_KEEP:-5}"');
		const migrate = deploy.indexOf("npx prisma migrate deploy");
		expect(dump).toBeGreaterThan(0);
		expect(prune).toBeGreaterThan(dump);
		expect(migrate).toBeGreaterThan(prune);
		const block = deploy.slice(prune, migrate);
		// Same guards as docker-entrypoint.sh: not a number means the default, never fewer than one.
		expect(block).toContain("case \"$pre_migrate_keep\" in ''|*[!0-9]*) pre_migrate_keep=5 ;; esac");
		expect(block).toContain('[ "$pre_migrate_keep" -ge 1 ] || pre_migrate_keep=1');
		expect(block).toContain("-name 'pre-migrate-*.sql.gz'");
		expect(block).toContain('tail -n +"$((pre_migrate_keep + 1))"');
		const entrypoint = repoFile("docker-entrypoint.sh");
		expect(entrypoint).toContain('keep="${PRE_MIGRATE_BACKUP_KEEP:-5}"');
	});

	it("documents both switches where RUN_MIGRATIONS_ON_START is documented", () => {
		for (const file of ["deploy/README.md", "docs/ci-gates.md"]) {
			const text = repoFile(file);
			expect(text).toContain("RUN_MIGRATIONS_ON_START");
			expect(text).toContain("SKIP_PRE_MIGRATE_BACKUP");
			expect(text).toContain("PRE_MIGRATE_BACKUP_KEEP");
		}
	});
});

describe("FR2-P2-5: a storage root that lists as empty", () => {
	it("keeps the index while it has live entries, and says so in both languages", async () => {
		const { keptIndexOfEmptyRoot } = await import("@/lib/storage/sync-reconcile");
		const copy = await import("@/lib/i18n/dictionaries/storage-hardening-api");
		expect(copy.zh["backend.storage.syncEmptyRootKept"]).toContain("{count}");
		expect(copy.en["backend.storage.syncEmptyRootKept"]).toContain("{count}");

		const kept = keptIndexOfEmptyRoot({ storageNodeId: "node_1", driver: "LOCAL", directory: "", listed: 0, liveIndexed: 3 });
		expect(kept).toContain("3");
		expect(kept).not.toContain("backend.storage");
		expect(mocks.warn).toHaveBeenCalledWith("storage:sync", expect.stringContaining("index kept"), expect.objectContaining({ storageNodeId: "node_1", liveIndexed: 3 }));
	});

	it("lets every other listing be acted on", async () => {
		const { keptIndexOfEmptyRoot } = await import("@/lib/storage/sync-reconcile");
		const root = { storageNodeId: "node_1", driver: "SFTP", directory: "", listed: 0, liveIndexed: 3 };
		// A folder below the root that was emptied, a root with something in it, a root with nothing indexed.
		expect(keptIndexOfEmptyRoot({ ...root, directory: "photos" })).toBeNull();
		expect(keptIndexOfEmptyRoot({ ...root, listed: 1 })).toBeNull();
		expect(keptIndexOfEmptyRoot({ ...root, liveIndexed: 0 })).toBeNull();
		expect(mocks.warn).not.toHaveBeenCalled();
	});
});

describe("FR2 minor: the ITSM connection list without its backlog", () => {
	it("logs the failed backlog read instead of swallowing it, and still answers the list", async () => {
		const failure = new Error("relation \"itsm_events\" is locked");
		mocks.backlog.mockRejectedValueOnce(failure);
		const { listItsmConnections } = await import("@/lib/itsm/service-connections");
		// No session narrows nothing in the stand-in; on PostgreSQL an unknown customer has no connections.
		const session = { userId: "fc2-nobody", roles: ["operator" as const], currentTeamId: `fc2-none-${randomUUID()}` };
		await expect(listItsmConnections(session)).resolves.toEqual([]);
		expect(mocks.backlog).toHaveBeenCalledTimes(1);
		expect(mocks.warn).toHaveBeenCalledWith("itsm", expect.stringContaining("backlog could not be read"), failure, { connections: 0 });
	});
});

describe.skipIf(!DATABASE)("FR2-P2-2 on PostgreSQL: an edited budget alerts again", () => {
	const teamId = `fc2-budget-${randomUUID()}`;
	const session = { userId: teamId, roles: ["operator" as const], currentTeamId: teamId };
	const managers = [`${teamId}-a`, `${teamId}-b`];
	// The period that is running: an edit clears the receipts of the current period, on the real clock.
	const now = new Date();
	let effectiveDate: Date;
	let periodStart: string;
	let prisma: typeof import("@/lib/db").prisma;
	let budgets: typeof import("@/lib/cost/service-budgets");
	let deliveries: typeof import("@/lib/cost/budget-deliveries");
	let announce: MockInstance<typeof import("@/lib/notification/service").announceStoredNotifications>;

	beforeAll(async () => {
		const database = new URL(process.env.DATABASE_URL!);
		if (!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) || !/audit|test|_ci/.test(database.pathname)) {
			throw new Error("requires an isolated loopback audit/test database");
		}
		({ prisma } = await import("@/lib/db"));
		budgets = await import("@/lib/cost/service-budgets");
		effectiveDate = budgets.getBudgetPeriodRange("monthly", now).start;
		periodStart = effectiveDate.toISOString().slice(0, 10);
		deliveries = await import("@/lib/cost/budget-deliveries");
		const notifications = await import("@/lib/notification/service");
		announce = vi.spyOn(notifications, "announceStoredNotifications").mockResolvedValue(undefined);
		await prisma.team.create({ data: { id: teamId, slug: teamId, name: teamId } });
		await prisma.identityTemplate.create({ data: { id: teamId, name: teamId, permissions: ["cost:manage"] } });
		await prisma.user.createMany({ data: managers.map((id) => ({ id, username: id, passwordHash: "fixture", status: "ACTIVE" })) });
		await prisma.teamMember.createMany({ data: managers.map((userId) => ({ teamId, userId, identityTemplateId: teamId })) });
	});

	afterAll(async () => {
		announce?.mockRestore();
		await prisma.notification.deleteMany({ where: { userId: { in: managers } } });
		await prisma.costEntry.deleteMany({ where: { teamId } });
		await prisma.costBudget.deleteMany({ where: { teamId } });
		await prisma.user.deleteMany({ where: { id: { in: managers } } });
		await prisma.identityTemplate.deleteMany({ where: { id: teamId } });
		await prisma.team.delete({ where: { id: teamId } });
		await prisma.$disconnect();
	});

	it("re-alerts after a limit or threshold edit, with the old notices still in the inbox", async () => {
		const budget = await prisma.costBudget.create({ data: { teamId, name: "Compute", category: "vps", currency: "EUR", limitAmount: "100" } });
		await prisma.costEntry.create({ data: { teamId, category: "vps", currency: "EUR", provider: "fixture", amount: "85", effectiveDate } });
		const fixture = new Set(managers);
		/** Who of the two managers the next check told, and with which notice. */
		const check = async () => {
			announce.mockClear();
			const result = await budgets.checkBudgetAlerts(now, session);
			const told = announce.mock.calls.flatMap(([page]) => [...page] as Array<{ userId: string; messageCode?: string | null; actionUrl?: string | null }>)
				.filter((row) => fixture.has(row.userId) && row.actionUrl?.includes(budget.id))
				.map((row) => `${row.userId.slice(-1)}:${row.messageCode}`).sort();
			return { told, status: result.budgets.find((row) => row.id === budget.id)?.usageStatus };
		};
		const receipts = async () => Number((await prisma.$queryRaw<{ count: bigint }[]>`
			SELECT count(*) AS count FROM cost_budget_alert_deliveries WHERE budget_id = ${budget.id} AND user_id IN (${managers[0]}, ${managers[1]})`)[0]!.count);
		const inbox = () => prisma.notification.count({ where: { userId: { in: managers }, actionUrl: { startsWith: `/cost-summary?budget=${budget.id}` } } });

		// 85 of 100 at an 80% threshold: both managers are warned, once.
		expect(await check()).toEqual({ told: ["a:costBudgetAlert", "b:costBudgetAlert"], status: "threshold" });
		expect(await check()).toMatchObject({ told: [] });
		expect(await receipts()).toBe(2);
		expect(await inbox()).toBe(2);

		// The limit is edited. The edit clears the period's receipts, and the two notices of the old limit are
		// still in the inbox under the same link: they used to be adopted as deliveries in the next check, which
		// put the receipts back and kept the budget silent for the rest of the period.
		await budgets.updateCostBudget(budget.id, { limitAmount: "95.00" }, session);
		expect(await receipts()).toBe(0);
		expect(await check()).toEqual({ told: ["a:costBudgetAlert", "b:costBudgetAlert"], status: "threshold" });
		expect(await inbox()).toBe(4);
		expect(await check()).toMatchObject({ told: [] });

		// A rename changes nothing the budget alerts on: the receipts stand, nobody is told again.
		await budgets.updateCostBudget(budget.id, { name: "Compute (renamed)" }, session);
		expect(await receipts()).toBe(2);
		expect(await check()).toMatchObject({ told: [] });

		// The installers run the backfill on every upgrade. After a threshold edit it must not rebuild the
		// receipts from the notices of the old threshold.
		await budgets.updateCostBudget(budget.id, { alertThresholdPercent: 70 }, session);
		await deliveries.ensureBudgetDeliveryTable({ backfill: true });
		expect(await receipts()).toBe(0);
		expect(await check()).toEqual({ told: ["a:costBudgetAlert", "b:costBudgetAlert"], status: "threshold" });
		expect(await inbox()).toBe(6);

		// What the adoption is for still works: a release without the ledger delivers after the last edit
		// (a rolling upgrade). That notice counts, and its reader is not told twice.
		const edited = await budgets.updateCostBudget(budget.id, { alertThresholdPercent: 60 }, session);
		await prisma.notification.create({ data: {
			teamId, userId: managers[0]!, type: "system", title: "legacy", message: "legacy",
			actionUrl: deliveries.budgetAlertActionUrl(budget.id, periodStart, "threshold"),
			createdAt: new Date(new Date(edited.updatedAt).getTime() + 1000),
		} });
		expect(await check()).toEqual({ told: ["b:costBudgetAlert"], status: "threshold" });
		expect(await receipts()).toBe(2);

		// Lowered below what is already spent: the over-limit notice goes out, and only once.
		await budgets.updateCostBudget(budget.id, { limitAmount: "80.00" }, session);
		expect(await check()).toEqual({ told: ["a:costBudgetExhausted", "b:costBudgetExhausted"], status: "exhausted" });
		expect(await check()).toMatchObject({ told: [] });
	}, 60_000);
});
