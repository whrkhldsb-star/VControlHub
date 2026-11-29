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

		it("wires createPsqlMetaCommandFilter({ dropRestrictLines: true }) in scripts/restore.mjs", () => {
			const src = readRepoFile("scripts/restore.mjs");
			expect(src).toContain("createPsqlMetaCommandFilter({ dropRestrictLines: true })");
		});
	});

	describe("R2-P1-2: Dollar-quote boundary after digits/parameters (1$a$, $1$a$, 1.5$q$)", () => {
		it("rejects meta-command injections hidden after numeric/parameter-prefixed dollar quotes", async () => {
			await expect(runFilter("SELECT 1$a$ ' $a$ \\! id #'\n")).rejects.toThrow(/meta-command/i);
			await expect(runFilter("SELECT $1$a$ ' $a$ \\! id #'\n")).rejects.toThrow(/meta-command/i);
			await expect(runFilter("SELECT 1.5$q$ ' $q$ \\! id #'\n")).rejects.toThrow(/meta-command/i);
			// Identifier prefixes must STILL fail closed
			await expect(runFilter("SELECT x$q$\n\\! id\n")).rejects.toThrow(/meta-command/i);
			await expect(runFilter("SELECT x1$q$\n\\! id\n")).rejects.toThrow(/meta-command/i);
		});

		it("allows legitimate numeric-adjacent dollar-quoted literals without meta-commands", async () => {
			const sql = "SELECT 1$a$hello$a$;\n";
			await expect(runFilter(sql)).resolves.toBe(sql);
		});
	});

	describe("R2-P2-3: Glob-in-flag & non-system binary path hardening in command risk classifier", () => {
		it("elevates unquoted glob flags and non-system binary paths to high risk", () => {
			const bypasses = [
				"find /srv/data -dele?e",
				"find /srv/data -exe[c] id {} +",
				"find /srv/data -del*",
				'/tmp/cat -c "r\\m -rf /srv"',
				"./ls -la /srv/app",
				"/home/user/bin/tail -n 10 /var/log/app.log",
			];
			for (const cmd of bypasses) {
				const res = classifyCommandRisk(cmd, "LINUX");
				expect(["high", "critical"], `expected high/critical for: ${cmd}`).toContain(res.level);
			}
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

	describe("R2-P2-4: Sign-out-everywhere live socket & detached shell fan-out", () => {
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

		it("broadcasts publishUserSignoutAll in /api/auth/signout-all and handles wildcard in all WS layers", () => {
			expect(readRepoFile("src/app/api/auth/signout-all/route.ts")).toContain("publishUserSignoutAll");
			expect(readRepoFile("src/lib/ws/notification-ws.ts")).toContain("ALL_SESSIONS_TOKEN_HASH");
			expect(readRepoFile("src/lib/rdp/ws.ts")).toContain("ALL_SESSIONS_TOKEN_HASH");
			expect(readRepoFile("src/ssh-ws-proxy.ts")).toContain("ALL_SESSIONS_TOKEN_HASH");
		});
	});
});
