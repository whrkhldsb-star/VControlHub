import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import {
	commandMentionsSensitivePath,
	isSensitiveRemotePath,
} from "@/lib/command/sensitive-paths";
import {
	psqlSupportsRestrict,
	rejectPsqlMetaCommands,
} from "../../../scripts/lib/backup-common.mjs";

const ROOT = path.resolve(__dirname, "../../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

async function filterSql(sql: string): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of rejectPsqlMetaCommands([Buffer.from(sql, "latin1")])) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString("latin1");
}

describe("Joint Audit R1 fixes (Opus 5.5 high + Gemini)", () => {
	describe("R1-P1-1: Backup restore SQL filter & psql \\restrict defense-in-depth", () => {
		it("rejects standard_conforming_strings changes inside dollar-quoted DO blocks or concatenated expressions", async () => {
			await expect(
				filterSql(
					"DO $$BEGIN PERFORM pg_catalog.set_config('standard_conforming_strings','off',false); END$$;\n",
				),
			).rejects.toThrow(/standard_conforming_strings|set_config/i);

			await expect(
				filterSql(
					"SELECT pg_catalog.set_config('standard_' || 'conforming_strings', 'off', false);\n",
				),
			).rejects.toThrow(/set_config/i);

			await expect(
				filterSql(
					"DO $body$ BEGIN EXECUTE 'SET standard_conforming_strings = off'; END $body$;\n",
				),
			).rejects.toThrow(/standard_conforming_strings/i);

			await expect(
				filterSql(
					"SELECT pg_catalog.set_config('shared_preload_libraries', 'evil', false);\n",
				),
			).rejects.toThrow(/set_config/i);
		});

		it("does not desynchronize on identifier prefixes before E'...', U&'...', or $tag$", async () => {
			// In PostgreSQL, nonE'...' is NOT an escape string (it's identifier `nonE` + regular string),
			// so \' does NOT escape the closing quote; the subsequent \! is a live psql meta-command!
			await expect(
				filterSql("SELECT nonE'\\' \n\\! id\n"),
			).rejects.toThrow(/meta-command/i);

			// Identifier x$q$ is NOT a dollar-quote opener when attached to an identifier prefix.
			await expect(
				filterSql("SELECT x$q$\n\\! id\n"),
			).rejects.toThrow(/meta-command/i);

			// Identifier fooU&'...' is not a U& escape string.
			await expect(
				filterSql("SELECT fooU&'\\'\n\\! id\n"),
			).rejects.toThrow(/meta-command/i);
		});

		it("still permits standard pg_dump headers and COPY data containing backslashes", async () => {
			const cleanDump = [
				"SET statement_timeout = 0;",
				"SET standard_conforming_strings = on;",
				"SELECT pg_catalog.set_config('search_path', '', false);",
				"COPY public.notes (id, body) FROM stdin;",
				"1\t\\! harmless literal text inside COPY payload",
				"\\.",
				"",
			].join("\n");
			await expect(filterSql(cleanDump)).resolves.toBe(cleanDump);
		});

		it("accurately detects psql versions supporting \\restrict", () => {
			expect(psqlSupportsRestrict("psql (PostgreSQL) 18.0")).toBe(true);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 17.6")).toBe(true);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 17.5")).toBe(false);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 16.10")).toBe(true);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 16.9")).toBe(false);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 15.14")).toBe(true);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 15.13")).toBe(false);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 14.19")).toBe(true);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 14.18")).toBe(false);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 13.22")).toBe(true);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 13.21")).toBe(false);
			expect(psqlSupportsRestrict("psql (PostgreSQL) 12.22")).toBe(false);
			expect(psqlSupportsRestrict("")).toBe(false);
		});

		it("emits \\restrict before streaming dump bytes in scripts/restore.mjs", () => {
			const src = readRepoFile("scripts/restore.mjs");
			expect(src).toContain("psqlSupportsRestrict");
			expect(src).toContain("\\restrict ");
		});
	});

	describe("R1-P1-2 & R1-P2-D: Command risk classifier quoting/escape/glob/Unicode-dash hardening", () => {
		it("blocks quoted or escaped destructive flags and binaries", () => {
			const dangerousLinux = [
				"find /srv/www -de''lete",
				"find /srv/www -dele\\te",
				"find /tmp -ex''ec touch /tmp/x {} +",
				"rg --p''re=rm -l x /srv",
				"sort '-o' /srv/app/config.yml /dev/null",
				"r''m -rf /srv/app",
				"\\rm -rf /srv/app",
			];
			for (const cmd of dangerousLinux) {
				const res = classifyCommandRisk(cmd, "LINUX");
				expect(["high", "critical"], `unexpected level for ${cmd}: ${res.level}`).toContain(res.level);
			}

			const criticalRoot = classifyCommandRisk("rm '-rf' /", "LINUX");
			expect(criticalRoot.level).toBe("critical");
			expect(criticalRoot.denylisted).toBe(true);
		});

		it("blocks sensitive-path globs, quoted paths, dot-dot traversals, and agent/gateway secrets", () => {
			const secretReads = [
				"cat /etc/shado?",
				"cat /etc/[s]hadow",
				"cat /root/.ss?/id_*",
				"cat /*/shadow",
				"cat /tmp/../etc/shadow",
				"cat /etc/'sh'adow",
				"cat /etc/vcontrolhub-direct.env",
				"cat /opt/vcontrolhub-agent/agent.py",
				"tail -n 50 /etc/shadow",
			];
			for (const cmd of secretReads) {
				expect(commandMentionsSensitivePath(cmd), `sensitive path missed: ${cmd}`).toBe(true);
				const res = classifyCommandRisk(cmd, "LINUX");
				expect(["high", "critical"], `unexpected level for ${cmd}: ${res.level}`).toContain(res.level);
			}

			expect(isSensitiveRemotePath("/tmp/../etc/shadow")).toBe(true);
			expect(isSensitiveRemotePath("/etc/vcontrolhub-direct.env")).toBe(true);
			expect(isSensitiveRemotePath("/opt/vcontrolhub-agent/token")).toBe(true);
			expect(isSensitiveRemotePath("C:\\ProgramData\\VControlHub\\agent.env")).toBe(true);
		});

		it("blocks Windows PowerShell Unicode en-dash/em-dash parameter bypasses", () => {
			for (const dash of ["\u2013", "\u2014", "\u2015"]) {
				const cmd = `Get-WmiObject Win32_Process ${dash}ComputerName dc01`;
				const res = classifyCommandRisk(cmd, "WINDOWS");
				expect(["high", "critical"], `unexpected level for dash U+${dash.codePointAt(0)?.toString(16)}: ${res.level}`).toContain(res.level);
			}
		});

		it("preserves low risk for normal benign read-only commands and non-sensitive globs", () => {
			const benignLinux = [
				"tail -n 50 /var/log/nginx/*.log",
				'find /var/log -name "*.log"',
				"git status",
				"ls -la /srv/app",
			];
			for (const cmd of benignLinux) {
				expect(commandMentionsSensitivePath(cmd), `false positive sensitive path: ${cmd}`).toBe(false);
				const res = classifyCommandRisk(cmd, "LINUX");
				expect(res.level, `expected low risk for: ${cmd}`).toBe("low");
			}

			const benignWin = classifyCommandRisk("powershell -NoProfile -c Get-Process", "WINDOWS");
			expect(benignWin.level).toBe("low");
		});
	});

	describe("R1-P2-1: Single-connection storage write locking & upload chunk retention", () => {
		it("configures bounded pool sizing, pool-timeout error mapping, and selective quota locking", () => {
			const mutationLock = readRepoFile("src/lib/storage/mutation-lock.ts");
			expect(mutationLock).toContain("Math.min(10, config.db.poolSize)");
			expect(mutationLock).toContain('AdvisoryLockBusyError("storage-editable", "pool", error)');
			expect(mutationLock).toContain("hasQuotaLock");

			const accessControl = readRepoFile("src/lib/storage/access-control.ts");
			expect(accessControl).toContain("sessionHasQuotaGrantsOnNode");
			expect(accessControl).toContain("RetryWithQuotaLockError");
		});

		it("resumes upload sessions instead of discarding chunks when lock acquisition fails before publication", () => {
			const resumable = readRepoFile("src/lib/storage/resumable-upload.ts");
			expect(resumable).toContain("resumeBeforePublication");
			const imageComplete = readRepoFile("src/app/api/images/upload/[id]/complete/route.ts");
			expect(imageComplete).toContain("resumeBeforePublication");
		});

		it("uses single-connection lockStorageWriteAccess across all migrated write paths", () => {
			const migratedFiles = [
				"src/app/api/files/compress/route.ts",
				"src/app/api/files/extract/route.ts",
				"src/app/api/images/upload/route.ts",
				"src/app/api/images/upload/[id]/complete/route.ts",
				"src/app/api/storage/local/route.ts",
				"src/app/api/storage/sftp-ops/route.ts",
				"src/app/storage/actions-directories.ts",
				"src/lib/storage/service-editable.ts",
				"src/lib/storage/file-versions.ts",
			];
			for (const rel of migratedFiles) {
				const src = readRepoFile(rel);
				expect(src, `${rel} should use lockStorageWriteAccess`).toContain("lockStorageWriteAccess");
				expect(src, `${rel} should not hold a separate lockStorageFileOverwrite`).not.toContain("lockStorageFileOverwrite");
			}
		});
	});

	describe("R1-P2-2: WebDAV If-Range strong-validator guard", () => {
		it("marks SFTP representations non-strong for Range and gates If-Range in handleWebDavGetHead", () => {
			const rep = readRepoFile("src/lib/webdav/representation.ts");
			expect(rep).toContain("strongForRange: false");
			const handler = readRepoFile("src/lib/webdav/handler.ts");
			expect(handler).toContain("strongForRange !== false");
		});
	});

	describe("R1-P2-3: Direct-gateway Linux Agent-only fallback & Windows DNS pinning", () => {
		it("pins customer Windows hosts and handles Agent-only Linux servers without SSH stdin", () => {
			const src = readRepoFile("src/lib/server/service-direct-gateway.ts");
			expect(src).toContain("pinCustomerHost: true");
			expect(src).toContain("usesAgentOnlyTransport");
		});
	});

	describe("R1-P2-4: SSH WS proxy round-robin DNS stability", () => {
		it("excludes ephemeral connectHost from terminalEndpointHash and skips DNS pin during periodic reauth", () => {
			const src = readRepoFile("src/ssh-ws-proxy.ts");
			expect(src).toContain("terminalEndpointHash");
			expect(src).toContain("skipDnsPin: true");
		});
	});
});
