import { expect, it } from "vitest";
import { createPsqlMetaCommandFilter } from "../lib/dump-filter.mjs";

it.each(["UTF8", "LATIN1", "SQL_ASCII", "WIN1252", "SJIS", "BIG5"])('checks the dump grammar and preserves payload bytes for %s', async encoding => {
  const input = Buffer.from(`SET client_encoding = '${encoding}';\nCOPY public.test (value) FROM stdin;\n\xff\n\\.\n`, "latin1");
  const run = async () => Buffer.concat(await Array.fromAsync(createPsqlMetaCommandFilter({ targetSchema: "public" })([input])));
  if (["SJIS", "BIG5"].includes(encoding)) await expect(run()).rejects.toThrow();
  else await expect(run()).resolves.toEqual(input);
});

async function keepsStatement(dump: string) {
  const filtered = createPsqlMetaCommandFilter({ targetSchema: "public" })([Buffer.from(dump)]);
  return Buffer.concat(await Array.fromAsync(filtered)).toString().trim() === dump.trim();
}

it("keeps PostgreSQL 18's named NOT NULL constraints after column renames", async () => {
  const restore = (constraint: string) => keepsStatement(`CREATE TABLE public.app_source_apps (
    id text NOT NULL,
    source_id text CONSTRAINT ${constraint},
    sync_count integer DEFAULT 0 CONSTRAINT old_count_not_null NOT NULL
);\n`);
  await expect(restore('"app_source_apps_sourceId_not_null" NOT NULL')).resolves.toBe(true);
  for (const invalid of ["missing_clause", "NOT NULL", "other CHECK (false)", "other NOT NULL DEFAULT now()"]) {
    await expect(restore(invalid), invalid).rejects.toThrow("Unrecognized or unsafe SQL");
  }
});

// A list of times is dumped with its default cast twice, and a restore called the whole dump unsafe.
it("takes the default of every array column as pg_dump writes it, and no other expression in its place", async () => {
  const restore = (type: string, value: string) => keepsStatement(`CREATE TABLE public.incidents (
    id text NOT NULL,
    openings ${type}[] DEFAULT ${value} NOT NULL,
    held boolean DEFAULT false NOT NULL
);\n`);
  const time = "timestamp(3) without time zone";
  await expect(restore(time, `(ARRAY[]::timestamp without time zone[])::${time}[]`)).resolves.toBe(true);
  await expect(restore("text", "ARRAY[]::text[]")).resolves.toBe(true);
  await expect(restore("text", "ARRAY['a'::text, 'b'::text]")).resolves.toBe(true);
  for (const value of [`(ARRAY[]::timestamp without time zone[])`, `(pg_read_file('/etc/passwd'))::${time}[]`, `(ARRAY[now()]::text[])::text[] || ARRAY[pg_sleep(9)]`, "(SELECT ARRAY[]::text[])::text[]"]) {
    await expect(restore(time, value), value).rejects.toThrow("Unrecognized or unsafe SQL");
  }
});
