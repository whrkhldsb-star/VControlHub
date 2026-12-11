// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("R10 Part A & Part B regression tests", () => {
	// ── B-P2-5: Mixed-case ?schema= in migration + compatible checksums ────
	describe("B-P2-5 — migration avoids regnamespace case-folding and keeps compatible checksums", () => {
		it("uses pg_catalog.pg_namespace lookup and preserves all prior applied hashes", () => {
			const sql = readText("prisma/migrations/20260618100000_add_media_upload_sessions_55c/migration.sql");
			expect(sql).not.toContain("\r\n");
			expect(sql).not.toContain("::regnamespace");
			expect(sql).toContain("(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = current_schema())");

			const checker = readText("deploy/check-upgrade-migrations.mjs");
			expect(checker).toContain("726dbc797500287aec89fc333aa12d2a3a8b49eaf655643a9d499df4269e4a17");
			expect(checker).toContain("187cfea12743a506c609c65acef7d2d35b2d1a1358ab20168bbb58f66075e28b");
		});
	});

	// ── B-P2-7: Windows admin recovery scripts invoke tsx/cli directly ─────
	describe("B-P2-7 — recovery npm scripts avoid npx.cmd EINVAL on Windows", () => {
		it("uses process.execPath with require.resolve('tsx/cli') for all 4 recovery scripts", () => {
			const pkg = JSON.parse(readText("package.json")) as { scripts: Record<string, string> };
			for (const name of ["admin:reset-password", "admin:reset-2fa", "db:migrate-ssh-keys", "upload:recovery"]) {
				const script = pkg.scripts[name]!;
				expect(script, name).toContain("require.resolve('tsx/cli')");
				expect(script, name).toContain("spawnSync(process.execPath");
				expect(script, name).not.toContain("npx.cmd");
			}
		});
	});
});
