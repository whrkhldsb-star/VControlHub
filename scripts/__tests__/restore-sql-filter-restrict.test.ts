import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	psqlSupportsRestrict,
	rejectPsqlMetaCommands,
} from "../lib/backup-common.mjs";

const ROOT = path.resolve(__dirname, "../..");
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
});
