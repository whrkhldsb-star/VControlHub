// @vitest-environment node
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createPsqlMetaCommandFilter } from "../../../scripts/lib/backup-common.mjs";
import { historyPage, historyQuery, requestHistoryCursor } from "@/lib/ticket/history-page";
import { reconcileBufferWrite } from "@/lib/storage/reconcile-buffer-write";
import { pruneOffsiteObjects } from "@/lib/backup/offsite-retention";
import { pathEquals, pathStartsWith } from "@/lib/storage/path-filter";

const mocks = vi.hoisted(() => ({ list: vi.fn(), head: vi.fn(), del: vi.fn(), settings: vi.fn(), retire: vi.fn(), read: vi.fn(), stat: vi.fn() }));
vi.mock("@/lib/storage/fs-backend", () => ({ readBackingObject: mocks.read, statBackingObject: mocks.stat }));
vi.mock("@/lib/db", () => ({ prisma: { setting: { findMany: mocks.settings, deleteMany: mocks.retire }, backupRecord: { findMany: async () => [] }, vpsBackupRecord: { findMany: async () => [] } } }));
vi.mock("@/lib/storage/offsite/schema", () => ({ validateOffsiteConfigForUse: () => [], loadOffsiteConfig: () => ({ enabled: true, retentionDays: 30, pathPrefix: "backup/", provider: "s3", endpoint: "https://s3.test", region: "us-east-1", bucket: "b" }) }));
vi.mock("@/lib/storage/offsite/s3-client", async load => ({ ...await load<typeof import("@/lib/storage/offsite/s3-client")>(), S3Client: class { headObject = mocks.head; listObjects = mocks.list; deleteObject = mocks.del; } }));

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("never mutates punctuation siblings with WebDAV's exact or subtree predicates (Prisma/PostgreSQL)", async () => {
  const db = new URL(process.env.DATABASE_URL!);
  if (db.hostname !== "127.0.0.1" || !db.pathname.endsWith("_test")) throw Error("Requires loopback test database");
  const { prisma } = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  const { id } = await prisma.storageNode.create({ data: { name: "CF2", driver: "SFTP", basePath: "C:/files" } });
  try {
    for (const path of ["docs/my_file.txt", "docs/%", "docs/my-file.txt"]) {
      await prisma.fileEntry.create({ data: { storageNodeId: id, relativePath: path, entryType: "FILE", name: path } });
      await prisma.shareLink.create({ data: { storageNodeId: id, path, tokenHash: sha(id + path) } });
    }
    for (const path of ["DOCS/MY_FILE.TXT", "DOCS/%"]) {
      const exact = pathEquals(path, true), subtree = pathStartsWith(path + "/", true);
      expect(await prisma.shareLink.updateMany({ where: { storageNodeId: id, OR: [{ path: exact }, { path: subtree }] }, data: { revokedAt: new Date() } })).toEqual({ count: 1 });
      expect(await prisma.fileEntry.deleteMany({ where: { storageNodeId: id, OR: [{ relativePath: exact }, { relativePath: subtree }] } })).toEqual({ count: 1 });
    }
    expect(await prisma.fileEntry.findFirst({ where: { storageNodeId: id } })).toMatchObject({ relativePath: "docs/my-file.txt" });
    expect(await prisma.shareLink.findFirst({ where: { storageNodeId: id, path: "docs/my-file.txt" } })).toMatchObject({ revokedAt: null });
  } finally { await prisma.storageNode.delete({ where: { id } }); }
});
it.each(["replacement", "absent", "protected by extended retention", "legacy"])('retires a %s pending S3 deletion without issuing DELETE', async scenario => {
  const key = "backup/daily", old = { key, size: 42, etag: "old", lastModified: "2020-01-01" };
  const destination = JSON.stringify(["s3", "https://s3.test", "us-east-1", "b"]);
  const marker = { key: `backup-prune.pending.${sha(destination)}.${sha(key)}`, value: scenario === "legacy" ? key : JSON.stringify({ key, size: 42, etag: "old", modified: Date.parse(old.lastModified) }) };
  mocks.settings.mockResolvedValueOnce([]).mockResolvedValueOnce([marker]);
  mocks.head.mockResolvedValue(scenario === "absent" ? null : scenario === "replacement" ? { ...old, lastModified: "2024-01-01" } : old);
  // Even a stale listing after HEAD cannot authorize the old marker again.
  mocks.list.mockResolvedValue({ objects: [old] });
  expect(await pruneOffsiteObjects({ now: new Date(scenario === "protected by extended retention" ? "2020-01-10" : "2025-01-01") })).toMatchObject({ deleted: 0, errors: [] });
  expect(mocks.retire).toHaveBeenCalledWith({ where: marker });
  expect(mocks.del).not.toHaveBeenCalled();
});

it("proves the pre-write bytes before undoing a same-size failed SFTP edit", async () => {
  const error = Error("write rejected"), rollback = vi.fn(async () => ({ count: 1 }));
  const original = { size: 3, lastModifiedMs: 1, checksum: sha("old") };
  mocks.stat.mockResolvedValue(original); mocks.read.mockResolvedValueOnce(Buffer.from("old")).mockResolvedValueOnce(Buffer.from("???"));
  const input = { storageNode: { driver: "SFTP", basePath: "/root", server: null, host: null, port: null, username: null, hostKeySha256: null }, relativePath: "f", content: Buffer.from("new"), wasAbsent: false, original, error, rollback };
  await expect(reconcileBufferWrite(input)).rejects.toBe(error);
  await expect(reconcileBufferWrite(input)).rejects.toMatchObject({ cause: error });
  expect(rollback).toHaveBeenCalledTimes(1);
});

it("continues across equal timestamps and IDs in both ticket history tables", () => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ createdAt: new Date(1), id: String(i).padStart(3, "0") }));
  const p = historyPage(rows, rows); expect(p.escalations).toHaveLength(200); expect(p.comments).toHaveLength(0);
  const cursor = requestHistoryCursor(new Request(`https://hub.test/?cursor=${p.nextCursor}`));
  expect(historyQuery("e", cursor).where?.OR[1]).toEqual({ createdAt: new Date(1), id: { lt: "001" } });
  expect(historyQuery("c", cursor).where?.OR[1]).toEqual({ createdAt: new Date(1) });
  const p2 = historyPage(rows, rows.slice(0, 1)); expect(p2.comments).toHaveLength(199); expect(p2.nextCursor).toBe("1:c:002");
});

it.each(["UTF8", "LATIN1", "SQL_ASCII", "WIN1252", "SJIS", "BIG5"])('checks the dump grammar and preserves payload bytes for %s', async encoding => {
  const input = Buffer.from(`SET client_encoding = '${encoding}';\nCOPY public.test (value) FROM stdin;\n\xff\n\\.\n`, "latin1");
  const run = async () => Buffer.concat(await Array.fromAsync(createPsqlMetaCommandFilter({ targetSchema: "public" })([input])));
  if (["SJIS", "BIG5"].includes(encoding)) await expect(run()).rejects.toThrow();
  else await expect(run()).resolves.toEqual(input);
});
