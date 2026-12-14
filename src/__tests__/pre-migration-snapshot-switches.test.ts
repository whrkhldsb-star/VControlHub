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

	it("leaves deploy.sh's snapshot and its pruning to the release migration, and hands both switches through sudo", () => {
		const deploy = repoFile("deploy.sh");
		// .gitattributes keeps shell scripts LF on every checkout: a CR here breaks the script on the host.
		expect(deploy).not.toContain("\r");
		expect(deploy).not.toMatch(/deploy\/backup\.sh|prisma migrate status|pre_migrate_keep/);
		expect(deploy).toContain('[ -z "${SKIP_PRE_MIGRATE_BACKUP:-}" ] || migrate_env+=(SKIP_PRE_MIGRATE_BACKUP="$SKIP_PRE_MIGRATE_BACKUP")');
		expect(deploy).toContain('[ -z "${PRE_MIGRATE_BACKUP_KEEP:-}" ] || migrate_env+=(PRE_MIGRATE_BACKUP_KEEP="$PRE_MIGRATE_BACKUP_KEEP")');
		expect(deploy).toContain('sudo -u "$APP_USER" env "${migrate_env[@]}" node scripts/release-migrate.mjs --pre-migrate-backup --backup-dir "$pre_migrate_dir" --seed');
		const orchestrator = repoFile("scripts/release-migrate.mjs");
		expect(orchestrator).toContain("snapshotsToPrune(readdirSync(dir), env.PRE_MIGRATE_BACKUP_KEEP, path.basename(file))");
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
