import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createPsqlMetaCommandFilter } from "../lib/dump-filter.mjs";

const ROOT = path.resolve(__dirname, "../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

async function runFilter(sql: string): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of createPsqlMetaCommandFilter({ targetSchema: "public" })([Buffer.from(sql, "latin1")])) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("latin1");
}

describe("Restore command and literal handling", () => {
  describe("pg_dump 16.10+ \\restrict/\\unrestrict lines, where the restore runs psql under its own \\restrict", () => {
    it("blanks the dump's own \\restrict and \\unrestrict lines", async () => {
      const dump = [
        "\\restrict dumpKey1234567890",
        "SET statement_timeout = 0;",
        "SELECT 1;",
        "\\unrestrict dumpKey1234567890",
        "-- PostgreSQL database dump complete",
        "",
      ].join("\n");

      const stripped = await runFilter(dump);
      expect(stripped).not.toContain("\\restrict");
      expect(stripped).not.toContain("\\unrestrict");
      expect(stripped).toContain("SET statement_timeout = 0;");
      expect(stripped).toContain("-- PostgreSQL database dump complete");
    });

    it("still blocks a malicious meta-command between the guard lines", async () => {
      await expect(runFilter("\\restrict ok\n\\! id\n\\unrestrict ok\n")).rejects.toThrow(/meta-command/i);
    });
  });

  describe("Ambiguous numeric/parameter prefixes before $, E', and U&'", () => {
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
      // U&"..." Unicode-escaped identifiers
      await expect(runFilter('SET U&"st\\0061ndard_conforming_strings" TO off;\n')).rejects.toThrow(/unicode-escaped identifier/i);
      await expect(runFilter('SELECT pg_catalog.U&"set_confi\\0067"(\'search_path\',\'\',false);\n')).rejects.toThrow(/unicode-escaped identifier/i);
      await expect(runFilter('SELECT $$a$$U&"x";\n')).rejects.toThrow(/unicode-escaped identifier/i);
      // DO blocks, set_config written another way, client encodings with a backslash in a multibyte character,
      // SET NAMES however spelled, pg_settings and functions that run a query: none of them is a statement pg_dump writes.
      for (const sql of [
        "DO $$BEGIN EXECUTE 'SET standard_' || 'conforming_strings TO off'; END$$;\nSELECT '\\'' \\! id\n';\n",
        "SELECT \"set_config\"('standard_conforming_strings','off',false);\n",
        "SELECT pg_catalog.set_config\n('standard_' || 'conforming_strings','off',false);\n",
        "SET client_encoding = 'SJIS';\nSELECT E'\\x81\\x5c' \\! id\n';\n",
        "SET client_encoding = 'GBK';\n",
        "SET NAMES 'SJIS';\nSELECT E'\\x81\\x5c' \\! id\n';\n",
        "DO\n$$BEGIN PERFORM 1; END$$;\n",
        "SELECT U&'abc' UESCAPE '!';\n",
        "SET/**/NAMES 'SJIS';\nSELECT E'\x82\\' ; \\! id ; --';\n",
        "SET SESSION/**/NAMES 'SJIS';\n",
        "SET\nNAMES 'SJIS';\n",
        "UPDATE pg_catalog.pg_settings SET setting = 'off' WHERE name = 'standard' || '_conforming_strings';\n",
        "UPDATE pg_settings SET setting = 'SJIS' WHERE name = 'client' || '_encoding';\n",
        "SELECT query_to_xml('SELECT 1', false, false, '');\n",
      ]) await expect(runFilter(sql), sql).rejects.toThrow(/unsafe SQL statement/);
    });

    it("accepts every server encoding pg_dump may set", async () => {
      const sql = "SET client_encoding = 'UTF8';\nSET client_encoding = 'SQL_ASCII';\nSET client_encoding = 'LATIN1';\n";
      await expect(runFilter(sql)).resolves.toBe(sql);
    });

    it("strictly requires a \\restrict-capable psql in restore.mjs with no unrestricted override", () => {
      const src = readRepoFile("scripts/restore.mjs");
      expect(src).toContain("psqlSupportsRestrict");
      expect(src).toContain("CVE-2025-8714");
      expect(src).not.toContain("ALLOW_UNRESTRICTED_PSQL");
    });
  });
});
