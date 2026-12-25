import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createPsqlMetaCommandFilter } from "../lib/dump-filter.mjs";
import { psqlSupportsRestrict } from "../lib/dump-lines.mjs";

const ROOT = path.resolve(__dirname, "../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

async function filterSql(sql: string): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of createPsqlMetaCommandFilter({ targetSchema: "public" })([Buffer.from(sql, "latin1")])) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("latin1");
}

describe("the restore's SQL filter and psql's own \\restrict", () => {
  it("refuses a change of standard_conforming_strings, also hidden in a DO block or a concatenated name, and any other set_config", async () => {
    for (const sql of [
      "DO $$BEGIN PERFORM pg_catalog.set_config('standard_conforming_strings','off',false); END$$;\n",
      "SELECT pg_catalog.set_config('standard_' || 'conforming_strings', 'off', false);\n",
      "DO $body$ BEGIN EXECUTE 'SET standard_conforming_strings = off'; END $body$;\n",
      "SELECT pg_catalog.set_config('shared_preload_libraries', 'evil', false);\n",
    ]) await expect(filterSql(sql), sql).rejects.toThrow(/unsafe SQL statement/);
  });

  it("does not desynchronize on identifier prefixes before E'...', U&'...', or $tag$", async () => {
    // In PostgreSQL, nonE'...' is NOT an escape string (it's identifier `nonE` + regular string),
    // so \' does NOT escape the closing quote; the subsequent \! is a live psql meta-command!
    await expect(filterSql("SELECT nonE'\\' \n\\! id\n")).rejects.toThrow(/meta-command/i);
    // Identifier x$q$ is NOT a dollar-quote opener when attached to an identifier prefix.
    await expect(filterSql("SELECT x$q$\n\\! id\n")).rejects.toThrow(/meta-command/i);
    // Identifier fooU&'...' is not a U& escape string.
    await expect(filterSql("SELECT fooU&'\\'\n\\! id\n")).rejects.toThrow(/meta-command/i);
  });

  it("permits pg_dump's own header and COPY data containing backslashes, without the search path the restore sets itself", async () => {
    const header = "SET statement_timeout = 0;\nSET standard_conforming_strings = on;\n";
    const copy = "COPY public.notes (id, body) FROM stdin;\n1\t\\! harmless literal text inside COPY payload\n\\.\n";
    await expect(filterSql(`${header}SELECT pg_catalog.set_config('search_path', '', false);\n${copy}`)).resolves.toBe(`${header}\n${copy}`);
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
