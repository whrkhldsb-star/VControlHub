import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import {
	ALL_SESSIONS_TOKEN_HASH,
	SESSION_SIGNOUT_MESSAGE_TYPE,
	deliverSessionSignout,
	onSessionSignout,
	readSessionSignout,
} from "@/lib/ws/session-signout";
import {
	createPsqlMetaCommandFilter,
	rejectPsqlMetaCommands,
} from "../../../scripts/lib/backup-common.mjs";

const ROOT = path.resolve(__dirname, "../../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

async function runFilter(sql: string, options?: { dropRestrictLines?: boolean }): Promise<string> {
	const filter = options
		? createPsqlMetaCommandFilter(options)
		: rejectPsqlMetaCommands;
	const chunks: Buffer[] = [];
	for await (const chunk of filter([Buffer.from(sql, "latin1")])) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString("latin1");
}

describe("Joint Audit R2 fixes (Opus 5.5 high + Gemini)", () => {
	describe("R2-P1-1: Strip pg_dump 16.10+ \\restrict/\\unrestrict lines when restore.mjs injects its own \\restrict", () => {
		it("strips dump-embedded \\restrict and \\unrestrict lines when dropRestrictLines is true", async () => {
			const dump = [
				"\\restrict dumpKey1234567890",
				"SET statement_timeout = 0;",
				"SELECT 1;",
				"\\unrestrict dumpKey1234567890",
				"-- PostgreSQL database dump complete",
				"",
			].join("\n");

			const stripped = await runFilter(dump, { dropRestrictLines: true });
			expect(stripped).not.toContain("\\restrict");
			expect(stripped).not.toContain("\\unrestrict");
			expect(stripped).toContain("SET statement_timeout = 0;");
			expect(stripped).toContain("-- PostgreSQL database dump complete");

			// Drill path (default dropRestrictLines: false) keeps lines untouched
			const preserved = await runFilter(dump);
			expect(preserved).toBe(dump);
		});

		it("still blocks malicious meta-commands even when dropRestrictLines is true", async () => {
			await expect(
				runFilter("\\restrict ok\n\\! id\n\\unrestrict ok\n", { dropRestrictLines: true }),
			).rejects.toThrow(/meta-command/i);
		});

		it("wires createPsqlMetaCommandFilter({ dropRestrictLines: true, targetSchema: schema }) in scripts/restore.mjs", () => {
			const src = readRepoFile("scripts/restore.mjs");
			expect(src).toContain("createPsqlMetaCommandFilter({ dropRestrictLines: true, targetSchema: schema })");
		});
	});

	describe("R2-P1-2 & R3-P1-1: Ambiguous numeric/parameter prefixes before $, E', and U&'", () => {
		it("refuses all numeric/parameter-prefixed dollar quotes and escape strings across PG 13–17", async () => {
			await expect(runFilter("SELECT 1$a$ ' $a$ \\! id #'\n")).rejects.toThrow(/ambiguous|meta-command/i);
			await expect(runFilter("SELECT $1$a$ ' $a$ \\! id #'\n")).rejects.toThrow(/ambiguous|meta-command/i);
			await expect(runFilter("SELECT 1.5$q$ ' $q$ \\! id #'\n")).rejects.toThrow(/ambiguous|meta-command/i);
			await expect(runFilter("SELECT 1a$q$\n\\! touch /tmp/pwned\n$q$;\n")).rejects.toThrow(/ambiguous|meta-command/i);
			await expect(runFilter("SELECT $1a$q$\n\\! id\n$q$;\n")).rejects.toThrow(/ambiguous|meta-command/i);
			await expect(runFilter("SELECT 0x1$q$\n\\! id\n$q$;\n")).rejects.toThrow(/ambiguous|meta-command/i);
			await expect(runFilter("SELECT 1e$q$\n\\! id\n$q$;\n")).rejects.toThrow(/ambiguous|meta-command/i);
			await expect(runFilter("SELECT 1_$q$\n\\! id\n$q$;\n")).rejects.toThrow(/ambiguous|meta-command/i);
			await expect(runFilter("SELECT 1E'\\''\n\\! id\n';\n")).rejects.toThrow(/ambiguous|meta-command/i);
			await expect(runFilter("SELECT 1U&'x'\n\\! id\n';\n")).rejects.toThrow(/ambiguous|meta-command/i);
			// Identifier prefixes must STILL fail closed
			await expect(runFilter("SELECT x$q$\n\\! id\n")).rejects.toThrow(/meta-command/i);
			await expect(runFilter("SELECT x1$q$\n\\! id\n")).rejects.toThrow(/meta-command/i);
			await expect(runFilter("SELECT foo$1$a$\n\\! id\n")).rejects.toThrow(/meta-command/i);
			// High-byte (\x80-\xff) dollar-quote tags valid in PostgreSQL psqlscan.l must stay in sync
			await expect(runFilter("SELECT $\xc3\xa9$'$\xc3\xa9$ \\! id\n';\n")).rejects.toThrow(/meta-command/i);
			await expect(runFilter("SELECT $\xe9$'$\xe9$ \\! id\n';\n")).rejects.toThrow(/meta-command/i);
			await expect(runFilter("SELECT $a\xe9$'$a\xe9$ \\! id\n';\n")).rejects.toThrow(/meta-command/i);
			// R5: DO blocks with concatenated EXECUTE, multiline/quoted set_config, and non-UTF8 client_encoding
			await expect(
				runFilter("DO $$BEGIN EXECUTE 'SET standard_' || 'conforming_strings TO off'; END$$;\nSELECT '\\'' \\! id\n';\n"),
			).rejects.toThrow(/dynamic SQL|standard_conforming_strings/i);
			await expect(
				runFilter("SELECT \"set_config\"('standard_conforming_strings','off',false);\n"),
			).rejects.toThrow(/set_config|standard_conforming_strings/i);
			await expect(
				runFilter("SELECT pg_catalog.set_config\n('standard_' || 'conforming_strings','off',false);\n"),
			).rejects.toThrow(/set_config/i);
			await expect(
				runFilter("SET client_encoding = 'SJIS';\nSELECT E'\\x81\\x5c' \\! id\n';\n"),
			).rejects.toThrow(/client_encoding/i);
			await expect(
				runFilter("SET client_encoding = 'GBK';\n"),
			).rejects.toThrow(/client_encoding/i);
			await expect(
				runFilter("SET NAMES 'SJIS';\nSELECT E'\\x81\\x5c' \\! id\n';\n"),
			).rejects.toThrow(/client_encoding/i);
			await expect(
				runFilter("DO\n$$BEGIN PERFORM 1; END$$;\n"),
			).rejects.toThrow(/dynamic SQL/i);
			// R6: U&"..." Unicode-escaped identifiers and UESCAPE bypasses
			await expect(
				runFilter('SET U&"st\\0061ndard_conforming_strings" TO off;\n'),
			).rejects.toThrow(/unicode-escaped identifier/i);
			await expect(
				runFilter('SELECT pg_catalog.U&"set_confi\\0067"(\'search_path\',\'\',false);\n'),
			).rejects.toThrow(/unicode-escaped identifier/i);
			await expect(
				runFilter("SELECT U&'abc' UESCAPE '!';\n"),
			).rejects.toThrow(/dynamic SQL/i);
			// R7: SET/**/NAMES, multiline SET\nNAMES, and UPDATE pg_settings bypasses
			await expect(
				runFilter("SET/**/NAMES 'SJIS';\nSELECT E'\x82\\' ; \\! id ; --';\n"),
			).rejects.toThrow(/client_encoding/i);
			await expect(
				runFilter("SET SESSION/**/NAMES 'SJIS';\n"),
			).rejects.toThrow(/client_encoding/i);
			await expect(
				runFilter("SET\nNAMES 'SJIS';\n"),
			).rejects.toThrow(/client_encoding/i);
			await expect(
				runFilter("UPDATE pg_catalog.pg_settings SET setting = 'off' WHERE name = 'standard' || '_conforming_strings';\n"),
			).rejects.toThrow(/pg_settings/i);
			await expect(
				runFilter("UPDATE pg_settings SET setting = 'SJIS' WHERE name = 'client' || '_encoding';\n"),
			).rejects.toThrow(/pg_settings/i);
			await expect(
				runFilter('SELECT $$a$$U&"x";\n'),
			).rejects.toThrow(/unicode-escaped identifier/i);
			await expect(
				runFilter("SELECT query_to_xml('SELECT 1', false, false, '');\n"),
			).rejects.toThrow(/dynamic SQL/i);
		});

		it("allows standard separated dollar-quoted literals, valid server encodings, string comments mentioning uescape, scientific notation, and parameters", async () => {
			const sql = "SET client_encoding = 'UTF8';\nSET client_encoding = 'SQL_ASCII';\nSET client_encoding = 'LATIN1';\nCOMMENT ON TABLE public.items IS 'mentions uescape safely';\nSELECT 1, 1e5, $1, $a$hello$a$, $\xe9$ok$\xe9$, E'line1\\nline2';\n";
			await expect(runFilter(sql)).resolves.toBe(sql);
		});

		it("strictly requires a \\restrict-capable psql in restore.mjs with no unrestricted override", () => {
			const src = readRepoFile("scripts/restore.mjs");
			expect(src).toContain("psqlSupportsRestrict");
			expect(src).toContain("CVE-2025-8714");
			expect(src).not.toContain("ALLOW_UNRESTRICTED_PSQL");
		});
	});

	describe("R2-P2-3 & R3-P2-3: Glob-in-flag, leading-glob, and non-system binary path hardening", () => {
		it("elevates unquoted globs that can expand to flags and non-system binary paths to high risk", () => {
			const bypasses = [
				"find /srv/data -dele?e",
				"find /srv/data -exe[c] id {} +",
				"find /srv/data -del*",
				"find /srv/data *",
				"find /srv/data ?elete",
				"find /srv/data [-]delete",
				"find /srv/data ''*",
				"find /srv/data ''{a,-delete}",
				"rg foo *",
				"sudo -u * ls",
				"sudo -u ? ls",
				"sudo -u [r]* ls /var/www",
				"sudo -u {root,sh} ls",
				"sudo -s ls",
				"sudo -i ls",
				"sudo -e /etc/hosts",
				"sudo -E ls /var/log",
				'/tmp/cat -c "r\\m -rf /srv"',
				"./ls -la /srv/app",
				"/home/user/bin/tail -n 10 /var/log/app.log",
			];
			for (const cmd of bypasses) {
				const res = classifyCommandRisk(cmd, "LINUX");
				expect(["high", "critical"], `expected high/critical for: ${cmd}`).toContain(res.level);
			}
			// Normal non-interactive sudo with literal username stays medium (low + sudo elevation)
			expect(classifyCommandRisk("sudo -n -u postgres ls /var/log", "LINUX").level).toBe("medium");
		});

		it("keeps bare and standard system-dir read-only binaries at low risk", () => {
			const safe = [
				"/usr/bin/ls -la /srv/app",
				"/bin/cat /var/log/app.log",
				'find /var/log -name "*.log"',
				"tail -n 50 /var/log/nginx/*.log",
			];
			for (const cmd of safe) {
				const res = classifyCommandRisk(cmd, "LINUX");
				expect(res.level, `expected low risk for: ${cmd}`).toBe("low");
			}
		});
	});

	describe("R2-P2-4 & R3-P2-4: Sign-out-everywhere fan-out & closed-socket leak guard", () => {
		it("accepts and delivers the ALL_SESSIONS_TOKEN_HASH wildcard marker", () => {
			const msg = { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: ALL_SESSIONS_TOKEN_HASH };
			expect(readSessionSignout(msg)).toBe(ALL_SESSIONS_TOKEN_HASH);
			const received: Array<[string, string]> = [];
			const detach = onSessionSignout((uid, hash) => received.push([uid, hash]));
			try {
				expect(deliverSessionSignout("user_42", msg)).toBe(true);
				expect(received).toEqual([["user_42", ALL_SESSIONS_TOKEN_HASH]]);
			} finally {
				detach();
			}
		});

		it("broadcasts publishUserSignoutAll, handles wildcard in all WS layers, and guards closed SSH sockets", () => {
			expect(readRepoFile("src/app/api/auth/signout-all/route.ts")).toContain("publishUserSignoutAll");
			expect(readRepoFile("src/lib/ws/notification-ws.ts")).toContain("ALL_SESSIONS_TOKEN_HASH");
			expect(readRepoFile("src/lib/rdp/ws.ts")).toContain("ALL_SESSIONS_TOKEN_HASH");
			const sshProxy = readRepoFile("src/ssh-ws-proxy.ts");
			expect(sshProxy).toContain("ALL_SESSIONS_TOKEN_HASH");
			// Ensure userId is only attached to still-open tracked sockets (never re-inserting closed sockets)
			expect(sshProxy).toMatch(/if \(ws\.readyState !== WebSocket\.OPEN\) return;\r?\n\tconst trackedSocket = socketSessionHashes\.get\(ws\);/);
		});
	});
});
