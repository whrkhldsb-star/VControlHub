// @vitest-environment node
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { reconcileBufferWrite } from "@/lib/storage/reconcile-buffer-write";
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

it("proves the pre-write bytes before undoing a same-size failed SFTP edit", async () => {
  const error = Error("write rejected"), rollback = vi.fn(async () => ({ count: 1 }));
  const original = { size: 3, lastModifiedMs: 1, checksum: sha("old") };
  mocks.stat.mockResolvedValue(original); mocks.read.mockResolvedValueOnce(Buffer.from("old")).mockResolvedValueOnce(Buffer.from("???"));
  const input = { storageNode: { driver: "SFTP", basePath: "/root", server: null, host: null, port: null, username: null, hostKeySha256: null }, relativePath: "f", content: Buffer.from("new"), wasAbsent: false, original, error, rollback };
  await expect(reconcileBufferWrite(input)).rejects.toBe(error);
  await expect(reconcileBufferWrite(input)).rejects.toMatchObject({ cause: error });
  expect(rollback).toHaveBeenCalledTimes(1);
});
