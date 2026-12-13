import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	warn: vi.fn(),
	backlog: vi.fn(),
	prisma: {
		itsmConnection: { findMany: vi.fn(async () => []) },
		$queryRaw: vi.fn(),
	},
}));

const repoFile = (relative: string) => readFileSync(path.resolve(__dirname, "../..", relative), "utf8");

beforeEach(() => {
	mocks.warn.mockClear();
});

describe("FR2-P2-4: pre-migration snapshot switches", () => {
	it("passes both switches into the app container next to RUN_MIGRATIONS_ON_START", () => {
		const compose = repoFile("docker-compose.yml").replace(/\r\n/g, "\n");
		const environment = compose.slice(compose.indexOf("RUN_MIGRATIONS_ON_START:"), compose.indexOf("SEED_ON_START:"));
		expect(environment).toContain("      SKIP_PRE_MIGRATE_BACKUP: ${SKIP_PRE_MIGRATE_BACKUP:-false}\n");
		expect(environment).toContain("      PRE_MIGRATE_BACKUP_KEEP: ${PRE_MIGRATE_BACKUP_KEEP:-5}\n");
	});

	it("prunes old snapshots in deploy.sh with the release migration's rule, after the new one is written", () => {
		const deploy = repoFile("deploy.sh");
		// .gitattributes keeps shell scripts LF on every checkout: a CR here breaks the script on the host.
		expect(deploy).not.toContain("\r");
		const dump = deploy.indexOf('"$APP_DIR/deploy/backup.sh" "$pre_migrate_dump"');
		const prune = deploy.indexOf('pre_migrate_keep="${PRE_MIGRATE_BACKUP_KEEP:-5}"');
		const migrate = deploy.indexOf("node scripts/release-migrate.mjs");
		expect(dump).toBeGreaterThan(0);
		expect(prune).toBeGreaterThan(dump);
		expect(migrate).toBeGreaterThan(prune);
		const block = deploy.slice(prune, migrate);
		// Same guards as scripts/release-migrate.mjs: not a number means the default, never fewer than one.
		expect(block).toContain("case \"$pre_migrate_keep\" in ''|*[!0-9]*) pre_migrate_keep=5 ;; esac");
		expect(block).toContain('[ "$pre_migrate_keep" -ge 1 ] || pre_migrate_keep=1');
		expect(block).toContain("-name 'pre-migrate-*.sql.gz'");
		expect(block).toContain('tail -n +"$((pre_migrate_keep + 1))"');
		const orchestrator = repoFile("scripts/release-migrate.mjs");
		expect(orchestrator).toContain("snapshotsToPrune(readdirSync(dir), env.PRE_MIGRATE_BACKUP_KEEP)");
		expect(orchestrator).toContain('Math.max(1, /^\\d+$/.test(keepSetting ?? "") ? Number(keepSetting) : 5)');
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
