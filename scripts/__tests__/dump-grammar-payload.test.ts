import { expect, it } from "vitest";
import { createPsqlMetaCommandFilter } from "../lib/backup-common.mjs";

it.each(["UTF8", "LATIN1", "SQL_ASCII", "WIN1252", "SJIS", "BIG5"])('checks the dump grammar and preserves payload bytes for %s', async encoding => {
  const input = Buffer.from(`SET client_encoding = '${encoding}';\nCOPY public.test (value) FROM stdin;\n\xff\n\\.\n`, "latin1");
  const run = async () => Buffer.concat(await Array.fromAsync(createPsqlMetaCommandFilter({ targetSchema: "public" })([input])));
  if (["SJIS", "BIG5"].includes(encoding)) await expect(run()).rejects.toThrow();
  else await expect(run()).resolves.toEqual(input);
});

// A list of times is dumped with its default cast twice, and a restore called the whole dump unsafe.
it("takes the default of every array column as pg_dump writes it, and no other expression in its place", async () => {
  const restore = async (type: string, value: string) => {
    const dump = `CREATE TABLE public.incidents (\n    id text NOT NULL,\n    openings ${type}[] DEFAULT ${value} NOT NULL,\n    held boolean DEFAULT false NOT NULL\n);\n`;
    const kept = Buffer.concat(await Array.fromAsync(createPsqlMetaCommandFilter({ targetSchema: "public" })([Buffer.from(dump)])));
    return kept.toString().trim() === dump.trim();
  };
  const time = "timestamp(3) without time zone";
  await expect(restore(time, `(ARRAY[]::timestamp without time zone[])::${time}[]`)).resolves.toBe(true);
  await expect(restore("text", "ARRAY[]::text[]")).resolves.toBe(true);
  await expect(restore("text", "ARRAY['a'::text, 'b'::text]")).resolves.toBe(true);
  for (const value of [`(ARRAY[]::timestamp without time zone[])`, `(pg_read_file('/etc/passwd'))::${time}[]`, `(ARRAY[now()]::text[])::text[] || ARRAY[pg_sleep(9)]`, "(SELECT ARRAY[]::text[])::text[]"]) {
    await expect(restore(time, value), value).rejects.toThrow("Unrecognized or unsafe SQL");
  }
});
