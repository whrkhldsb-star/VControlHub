// @vitest-environment node
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { pruneOffsiteObjects } from "@/lib/backup/offsite-retention";

const mocks = vi.hoisted(() => ({ list: vi.fn(), head: vi.fn(), del: vi.fn(), settings: vi.fn(), retire: vi.fn(), read: vi.fn(), stat: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { setting: { findMany: mocks.settings, deleteMany: mocks.retire }, backupRecord: { findMany: async () => [] }, vpsBackupRecord: { findMany: async () => [] } } }));
vi.mock("@/lib/storage/offsite/schema", () => ({ validateOffsiteConfigForUse: () => [], loadOffsiteConfig: () => ({ enabled: true, retentionDays: 30, pathPrefix: "backup/", provider: "s3", endpoint: "https://s3.test", region: "us-east-1", bucket: "b" }) }));
vi.mock("@/lib/storage/offsite/s3-client", async load => ({ ...await load<typeof import("@/lib/storage/offsite/s3-client")>(), S3Client: class { headObject = mocks.head; listObjects = mocks.list; deleteObject = mocks.del; } }));

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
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
