/**
 * Fable UX audit, Wave 3A: alerts, ITSM, tickets, cost, notifications, backups and the release/upgrade paths.
 *
 * Each block names the finding it pins. The services run for real against a mocked database, so what is asserted
 * is the rule (who may see and acknowledge what, what a deadline is counted from, what is charged to whom), not a
 * mock's return value. The domain suites next to each service hold the longer scenarios; this file is the index
 * of what the wave changed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, outbox, guard } = vi.hoisted(() => {
	const fn = () => vi.fn();
	return {
		db: {
			$queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
			alertRule: { findFirst: fn(), findUnique: fn() },
			alertIncident: { findMany: fn() },
			itsmEvent: { findFirst: fn(), findMany: fn(), findUnique: fn(), update: fn() },
			team: { findFirst: fn(), findMany: fn() },
			user: { findMany: fn() },
			server: { findMany: fn() },
			userServerAccess: { findFirst: fn() },
		},
		outbox: {
			scheduleDelivery: vi.fn(), lockOutboundStream: vi.fn(), readTicketSnapshot: vi.fn(), reconcileLegacyDestination: vi.fn(),
			enqueueTicketEvent: vi.fn(), listOutboundBacklog: vi.fn(), eventsWithQueuedDelivery: vi.fn(),
		},
		guard: { session: null as unknown },
		audit: vi.fn(),
	};
});

const root = path.resolve(__dirname, "../..");
const text = (file: string) => readFileSync(path.join(root, file), "utf8");

const operator = { userId: "u_ops", username: "ops", roles: ["operator" as const], mustChangePassword: false, currentTeamId: "team_a" };

beforeEach(() => {
	vi.clearAllMocks();
	for (const group of Object.values(db)) {
		if (typeof group === "function") (group as ReturnType<typeof vi.fn>).mockReset();
		else for (const method of Object.values(group)) method.mockReset();
	}
	db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(db));
	db.$queryRaw.mockResolvedValue([]);
	outbox.eventsWithQueuedDelivery.mockResolvedValue(new Set());
	outbox.listOutboundBacklog.mockResolvedValue(new Map());
	guard.session = operator;
});

describe("S4-P2-9 / S4-P2-10: releases and upgrades go through the migration gates, with a dump first", () => {
	const scripts = ["docker-entrypoint.sh", "deploy.sh", "deploy/upgrade.sh"];

	it("keeps the shell scripts and the workflow LF-only in the repository", () => {
		// Read from the index: the working tree of a Windows checkout may hold CRLF for the workflow.
		for (const file of scripts) expect(text(file)).not.toContain("\r");
	});

	it("verifies the migration chain and schema drift before a release is published", () => {
		const workflow = text(".github/workflows/release.yml").replace(/\r\n/g, "\n");
		const publish = workflow.indexOf("gh release create");
		const chain = workflow.indexOf("npx prisma migrate deploy");
		const drift = workflow.indexOf("npx prisma migrate diff");
		expect(chain).toBeGreaterThan(0);
		expect(drift).toBeGreaterThan(chain);
		expect(publish).toBeGreaterThan(drift);
		expect(workflow).toContain("--from-migrations prisma/migrations");
		expect(workflow).toContain("--to-schema prisma/schema.prisma");
		expect(workflow).toContain("SHADOW_DATABASE_URL:");
		// Same gate as ci.yml: structural drift fails the job.
		const ci = text(".github/workflows/ci.yml").replace(/\r\n/g, "\n");
		const gate = "grep -E '^\\s*\\[(\\*|\\+|-)\\]' drift-report.txt";
		expect(ci).toContain(gate);
		expect(workflow).toContain(gate);
	});

	it("dumps the database before the container applies pending migrations", () => {
		const entrypoint = text("docker-entrypoint.sh");
		const startup = entrypoint.slice(entrypoint.indexOf("run_startup_migrations() {"));
		const snapshot = startup.indexOf("if ! pre_migrate_backup; then");
		expect(snapshot).toBeGreaterThan(0);
		expect(snapshot).toBeLessThan(startup.indexOf("./node_modules/.bin/prisma migrate deploy"));
		// Refused: the lock is given back and the start fails, before any migration.
		expect(startup.slice(snapshot, startup.indexOf("./node_modules/.bin/prisma migrate deploy"))).toMatch(/release_migration_lock\n\s+return 1\n\s+fi/);
		expect(entrypoint).toContain('snapshot="${backup_dir}/pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"');
		expect(entrypoint).toContain('[ "${SKIP_PRE_MIGRATE_BACKUP:-false}" = "true" ]');
		// Only when there is something to apply to a database that already holds data.
		expect(entrypoint).toContain('[ "${state}" = "pending" ] || return 0');
		// A failed dump stops the start: the migrations do not run without it.
		expect(entrypoint).toMatch(/node scripts\/backup\.mjs "\$\{snapshot\}" \|\| \{[\s\S]*?return 1\n {2}\}/);
		// What the snapshot runs is in the image.
		expect(text("Dockerfile")).toContain("/app/scripts/backup.mjs");
	});

	it("dumps the database before deploy.sh applies pending migrations", () => {
		const deploy = text("deploy.sh");
		const dump = deploy.indexOf('pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).sql.gz');
		expect(dump).toBeGreaterThan(0);
		expect(dump).toBeLessThan(deploy.indexOf('sudo -u "$APP_USER" npx prisma migrate deploy'));
		expect(deploy).toContain('if [ "${SKIP_PRE_MIGRATE_BACKUP:-false}" = "true" ]; then');
		expect(deploy).toContain('"$APP_DIR/deploy/backup.sh" "$pre_migrate_dump" || {');
	});

	it("says when an upgrade follows a branch, and can follow published releases instead", () => {
		const upgrade = text("deploy/upgrade.sh");
		// Existing automation keeps working: the default is unchanged.
		expect(upgrade).toContain('UPGRADE_REF="${UPGRADE_REF:-main}"');
		expect(upgrade).toContain("if [[ ${UPGRADE_REF} == latest-release ]]; then");
		expect(upgrade).toContain("ls-remote --tags --refs --sort=-v:refname origin 'v*'");
		expect(upgrade).toContain("Set UPGRADE_REF=latest-release (or a tag such as v1.4.0) to install published releases only.");
		expect(upgrade.indexOf("resolve_upgrade_ref\n      git_app fetch origin")).toBeGreaterThan(0);
		// The dump before the migrations was already there; it stays.
		expect(upgrade).toContain('output="${BACKUP_DIR}/pre-upgrade-${stamp}.sql.gz"');
	});
});
