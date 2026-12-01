// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { startOfDayInAppTimeZone } from "@/lib/datetime/time-zone";
import { buildPortableDeploymentPackage } from "@/lib/deploy-export/service";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";
import { pgDumpSchemaArgs } from "../../../scripts/lib/backup-common.mjs";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("W6 — Shard 6 & Backup/Deploy/Prisma/TimeZone audit fixes", () => {
	it("P1-1: pgDumpSchemaArgs excludes sibling schemas for public and uses --schema for custom schemas", () => {
		expect(pgDumpSchemaArgs("public")).toEqual([]);
		expect(pgDumpSchemaArgs("public", ["tenant_b", "Reporting"])).toEqual(["--exclude-schema", '"tenant_b"', "--exclude-schema", '"Reporting"']);
		expect(pgDumpSchemaArgs("hub_private")).toEqual(["--schema", '"hub_private"']);
		expect(pgDumpSchemaArgs()).toEqual([]);
	});

	it("P1-2: restore.mjs resets target schema without CASCADE and checks cross-schema dependents", () => {
		const restore = readText("scripts/restore.mjs");
		expect(restore).toContain("pg_depend");
		expect(restore).not.toMatch(/DROP\s+(?:TABLE|TYPE)\b[^\n;]*\bCASCADE/i);
		expect(restore).toContain("RESTRICT");
	});

	it("P1-3: pg-adapter parses schema from DATABASE_URL and is used by db + recovery CLIs", () => {
		expect(parseDatabaseSchema("postgresql://u:p@localhost:5432/db?schema=hub_private")).toBe("hub_private");
		expect(parseDatabaseSchema("postgresql://u:p@localhost:5432/db")).toBe("public");
		for (const file of [
			"src/lib/db.ts",
			"scripts/reset-password.ts",
			"scripts/reset-2fa.ts",
			"prisma/migrate-encrypt-ssh-keys.ts",
		]) {
			expect(readText(file), file).toContain("createPrismaPgAdapter");
		}
	});

	it("P1-4: install.sh, check.sh, and upgrade.sh drop root privileges with runuser for probes and backup", () => {
		expect(readText("deploy/install.sh")).toContain('runuser -u "${APP_USER}" -- env SSH_WS_HOST=');
		expect(readText("deploy/check.sh")).toContain('runuser -u "${CHECK_APP_USER}" -- env SSH_WS_HOST=');
		expect(readText("deploy/upgrade.sh")).toContain('runuser -u "${backup_user}" -- env APP_DIR=');
	});

	it("P1-5 & P1-6: backup.mjs tolerates unreferenced missing LOCAL roots, deduplicates FILE_VERSION_DIR, and validates archive before publish", () => {
		const backup = readText("scripts/backup.mjs");
		expect(backup).toContain("'hasRefs'");
		expect(backup).toContain("alreadyCoveredByExternal");
		expect(backup).toContain("await inspectArchive(outputPath)");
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

	it("P1-8, P2-2, P2-11: restore.mjs supports Compose env-only DATABASE_URL and Windows unified maintenance locks + canonical env", () => {
		const restore = readText("scripts/restore.mjs");
		expect(restore).toContain("stableInstallRoot");
		expect(restore).toContain(".windows-deploy.lock");
		expect(restore).toContain("!process.env.ENV_FILE?.trim() && resolveComposeDatabaseUrl(process.env)");

		const winPub = readText("deploy/windows/publish-release.ps1");
		expect(winPub).toContain(".restore.lock");
		expect(winPub).toContain('-ConfigFile "');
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

	it("Shard 5 P2-7 & P2-18: deploy-export publishes PID + checks .restore.lock, and DST midnight-skip dates resolve cleanly", () => {
		const pkg = buildPortableDeploymentPackage({ domain: "panel.example.org", appName: "myhub" });
		const script = pkg.files["deploy.sh"];
		expect(script).toContain('printf "%s\\n" "$$" > "$DEPLOY_LOCK"');
		expect(script).toContain("$RESTORE_LOCK/owner");

		// America/Santiago springs forward from 00:00 -> 01:00 on 2026-09-06 (midnight does not exist)
		const instant = startOfDayInAppTimeZone(new Date("2026-09-06T15:00:00Z"), "America/Santiago");
		expect(instant).toBeInstanceOf(Date);
		expect(Number.isNaN(instant.getTime())).toBe(false);
		expect(instant.toISOString()).toBe("2026-09-06T04:00:00.000Z");
	});
});
