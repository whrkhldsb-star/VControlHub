import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const text = (file: string) => readFileSync(path.join(root, file), "utf8");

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
		expect(startup).toContain("set -- --pre-migrate-backup");
		// Refused: the start fails before any service runs.
		expect(startup).toMatch(/if ! node scripts\/release-migrate\.mjs "\$@"; then\n[\s\S]*?return 1\n {2}fi/);
		// The release migration snapshots under its lock, before prisma migrate deploy.
		const migrate = text("scripts/release-migrate.mjs");
		const snapshot = migrate.indexOf("await snapshotBeforeMigrating(");
		expect(snapshot).toBeGreaterThan(0);
		expect(snapshot).toBeLessThan(migrate.indexOf('step("prisma migrate deploy"'));
		expect(migrate).toContain('env.SKIP_PRE_MIGRATE_BACKUP === "true"');
		// Only when a database that already holds data will change: pending migrations, or stored secrets to seal.
		expect(migrate).toContain('if (state === "fresh") return;');
		expect(migrate).toContain('if (state === "current" && await probe("stored secrets check", [...sealStep(root, exists), "--pending"]) !== SEAL_PENDING_EXIT_CODE) return;');
		// A failed dump stops the start: neither the migrations nor the sealing run without it.
		expect(migrate).toContain("no migration was applied");
		expect(migrate).toContain("no stored secret was sealed");
		// What the snapshot runs is in the image.
		expect(text("Dockerfile")).toContain("/app/scripts/backup.mjs");
	});

	it("dumps the database before deploy.sh applies pending migrations, through the release migration", () => {
		const deploy = text("deploy.sh");
		const migrate = deploy.indexOf("node scripts/release-migrate.mjs --pre-migrate-backup --backup-dir \"$pre_migrate_dir\" --seed");
		expect(migrate).toBeGreaterThan(deploy.indexOf('pre_migrate_dir="${pre_migrate_dir:-$APP_DIR/backups}"'));
		expect(deploy).not.toContain("--cost-ledger");
	});

	it("says when an upgrade follows a branch, and can follow published releases instead", () => {
		const upgrade = text("deploy/upgrade.sh");
		// Existing automation keeps working: the default is unchanged.
		expect(upgrade).toContain('UPGRADE_REF="${UPGRADE_REF:-main}"');
		expect(upgrade).toContain("if [[ ${UPGRADE_REF} == latest-release ]]; then");
		expect(upgrade).toContain("ls-remote --tags --refs --sort=-v:refname origin 'v*'");
		expect(upgrade).toContain("Set UPGRADE_REF=latest-release (or a tag such as v1.4.0) to install published releases only.");
		expect(upgrade.indexOf("resolve_upgrade_ref\n      git_app fetch origin")).toBeGreaterThan(0);
		// The dump before the migrations is the release migration's snapshot, taken only when something is pending.
		expect(upgrade).not.toMatch(/pre-upgrade-\$|run_pre_upgrade_backup/);
		expect(text("deploy/package.sh")).toContain("local args=(--pre-migrate-backup)");
	});
});
