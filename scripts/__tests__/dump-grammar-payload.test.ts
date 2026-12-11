import { expect, it } from "vitest";
import { createPsqlMetaCommandFilter } from "../lib/backup-common.mjs";

it.each(["UTF8", "LATIN1", "SQL_ASCII", "WIN1252", "SJIS", "BIG5"])('checks the dump grammar and preserves payload bytes for %s', async encoding => {
  const input = Buffer.from(`SET client_encoding = '${encoding}';\nCOPY public.test (value) FROM stdin;\n\xff\n\\.\n`, "latin1");
  const run = async () => Buffer.concat(await Array.fromAsync(createPsqlMetaCommandFilter({ targetSchema: "public" })([input])));
  if (["SJIS", "BIG5"].includes(encoding)) await expect(run()).rejects.toThrow();
  else await expect(run()).resolves.toEqual(input);
});
