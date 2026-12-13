// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("W6 — Shard 6 & Backup/Deploy/Prisma/TimeZone audit fixes", () => {
	it("P1-4: install.sh, check.sh, and upgrade.sh drop root privileges with runuser for probes and backup", () => {
		// Both run the gateway probe through the shared helper, which drops to the service account under root.
		expect(readText("deploy/install.sh")).toContain('run_ssh_gateway_probe "${APP_DIR}" "${APP_USER:-}"');
		expect(readText("deploy/check.sh")).toContain('run_ssh_gateway_probe "${APP_DIR}" "${CHECK_APP_USER}" "${probe_env[@]}"');
		const common = readText("deploy/lib/common.sh");
		expect(common).toContain('local probe=(env SSH_WS_HOST="${SSH_WS_HOST:-}" SSH_WS_PORT="${SSH_WS_PORT:-}" SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}"');
		expect(common).toContain('runuser -u "${user}" -- "${probe[@]}"');
		// The pre-migration snapshot is the release migration's, run as the release builder and moved into the backups by root.
		expect(readText("deploy/upgrade.sh")).not.toContain("run_pre_upgrade_backup");
		expect(readText("deploy/package.sh")).toContain('with_install_env as_release_builder node scripts/release-migrate.mjs "${args[@]}"');
		expect(readText("deploy/package.sh")).toContain('chown --reference="${backups}" -- "${target}"');
	});

	it("P1-7, P2-5, P2-6, P2-7, P2-8, P2-9: Docker & Compose config, LF scripts, and bundled recovery CLIs", () => {
		const dockerfile = readText("Dockerfile");
		expect(dockerfile).toContain("ENV BACKUP_DIR=/app/backups");
		expect(dockerfile).toContain("ENV MEDIA_UPLOAD_TMP_DIR=/app/upload-tmp");
		expect(dockerfile).toContain("ENV VCONTROLHUB_DEPLOY_MODE=compose");

		const compose = readText("docker-compose.yml");
		expect(compose).toContain("STORAGE_DIRECT_ACCESS_SECRET");
		expect(compose).toContain("VCH_COMPOSE_BUILD_DATABASE_URL");
		expect(compose).toContain("app_upload_tmp:/app/upload-tmp");

		const gitattributes = readText(".gitattributes");
		expect(gitattributes).toContain("*.sh text eol=lf");
		expect(gitattributes).toContain("prisma/migrations/**/*.sql text eol=lf");

		for (const sh of ["docker-entrypoint.sh", "deploy/backup.sh", "deploy/install.sh", "deploy/check.sh", "deploy/upgrade.sh", "deploy.sh"]) {
			expect(readText(sh), sh).not.toContain("\r\n");
		}

		const pkg = JSON.parse(readText("package.json")) as { scripts: Record<string, string> };
		expect(pkg.scripts["build:runtime"]).toContain("scripts/reset-password.ts");
		expect(pkg.scripts["build:runtime"]).toContain("scripts/reset-2fa.ts");
		expect(pkg.scripts["build:runtime"]).toContain("scripts/upload-recovery.ts");
		expect(pkg.scripts["build:runtime"]).toContain("prisma/migrate-encrypt-ssh-keys.ts");
		expect(pkg.scripts["admin:reset-password"]).toContain("dist/reset-password.js");
		expect(pkg.scripts["admin:reset-2fa"]).toContain("dist/reset-2fa.js");
		expect(pkg.scripts["db:migrate-ssh-keys"]).toContain("dist/migrate-encrypt-ssh-keys.js");
		expect(pkg.scripts["upload:recovery"]).toContain("dist/upload-recovery.js");
	});

	it("P2-3 & P2-4: schema-local migrations and LF/CRLF + compatible checksum handling", () => {
		const m1 = readText("prisma/migrations/20260713213000_team_scope_and_ticket_links/migration.sql");
		expect(m1).toContain("current_schema()");
		expect(m1).not.toContain("public.%I");

		const m2 = readText("prisma/migrations/20260618100000_add_media_upload_sessions_55c/migration.sql");
		expect(m2).toContain("typnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = current_schema())");
		expect(m2).toContain("table_schema = current_schema()");
		expect(m2).toContain("connamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = current_schema())");

		const checker = readText("deploy/check-upgrade-migrations.mjs");
		expect(checker).toContain("COMPATIBLE_APPLIED_CHECKSUMS");
		expect(checker).toContain("crlfSql");
		expect(checker).toContain("WHERE n.nspname = '${schemaName}'");
	});

	it("P2-12, P2-13, P2-14, P2-15, P2-16, P2-17: installer proxy tokens, IPv6 brackets, ProtectHome, writable dirs, worker rollback, and backup page path", () => {
		const install = readText("deploy/install.sh");
		expect(install).toContain("__VCH_NEXT_UPSTREAM__");
		expect(install).toContain("__VCH_SSH_WS_UPSTREAM__");
		expect(install).toContain('listener_host "${NEXT_HOST}"');
		expect(install).toContain('listener_host "${SSH_WS_HOST}"');
		expect(install).toContain("ProtectHome=true");
		expect(install).toContain("IMAGE_UPLOAD_DIR");
		expect(install).toContain("VCH_STORAGE_ROOT");

		const deploySh = readText("deploy.sh");
		expect(deploySh).toContain("worker_was_active");
		expect(deploySh).toContain("worker_was_enabled");
		expect(deploySh).toContain("worker_enabled_by_deploy");

		const backupsPage = readText("src/app/backups/page.tsx");
		expect(backupsPage).toContain("resolvedBackupPath,");
	});
});
