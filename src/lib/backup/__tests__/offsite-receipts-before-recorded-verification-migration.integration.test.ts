// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { PLATFORM_RECEIPT_PREFIX } from "@/lib/settings/internal-keys";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { latestVerifiedOffsiteCopy } from "../offsite-retention";

const MIGRATION = "20261222020400_platform_offsite_receipts_before_recorded_verification";

/**
 * Releases before 2026-12-20 recorded no verification time in a platform backup's offsite receipt; an unversioned
 * receipt holding the object's ETag and modification time had been read back and was shown as verified at its upload.
 * The migration records that time, so the backups page reads the recorded time alone.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("platform offsite receipts before recorded verification (PostgreSQL)", () => {
  const id = `w5b-receipts-${randomUUID()}`;
  const destination = `s3://${id}`;
  const prefix = "vcontrolhub-backups/";
  const key = (name: string) => `${PLATFORM_RECEIPT_PREFIX}${id}-${name}`;
  const receipt = (name: string, fields: Record<string, unknown>) => ({
    key: key(name),
    value: JSON.stringify({ destination, key: `${prefix}2026-12-01/${id}-${name}.gz`, type: "DATABASE", versionId: null, ...fields }),
  });
  const stored = async (name: string) => (await prisma.setting.findUniqueOrThrow({ where: { key: key(name) } })).value;
  const migrate = () => applyMigrationSql(MIGRATION, { settings: `"key" LIKE '${PLATFORM_RECEIPT_PREFIX}${id}-%'` });

  beforeAll(() => assertDisposableTestDatabase());
  afterAll(async () => {
    await prisma.setting.deleteMany({ where: { key: { startsWith: `${PLATFORM_RECEIPT_PREFIX}${id}-` } } });
    await prisma.$disconnect();
  });

  it("records the upload as the verification of an unversioned copy that was read back, and nothing else", async () => {
    const etag = "\"etag\"";
    await prisma.setting.createMany({ data: [
      receipt("read-back", { uploadedAt: "2026-12-01T00:00:00.000Z", etag, modifiedAt: "2026-12-01T00:00:01.000Z" }),
      receipt("null-version", { uploadedAt: "2026-12-02T00:00:00.000Z", etag, modifiedAt: "2026-12-02T00:00:01.000Z", versionId: "null" }),
      receipt("not-read-back", { uploadedAt: "2026-12-05T00:00:00.000Z", etag }),
      receipt("versioned", { uploadedAt: "2026-12-06T00:00:00.000Z", etag, versionId: "v1" }),
      receipt("verified", { uploadedAt: "2026-11-30T00:00:00.000Z", etag, modifiedAt: "2026-11-30T00:00:01.000Z", verifiedAt: "2026-11-30T00:00:00.000Z" }),
    ] });
    const untouched = await Promise.all(["not-read-back", "versioned", "verified"].map(stored));
    expect(await latestVerifiedOffsiteCopy(destination, prefix)).toEqual(new Date("2026-11-30T00:00:00.000Z"));

    await migrate();

    expect(JSON.parse(await stored("read-back"))).toMatchObject({ verifiedAt: "2026-12-01T00:00:00.000Z", uploadedAt: "2026-12-01T00:00:00.000Z" });
    expect(JSON.parse(await stored("null-version"))).toMatchObject({ verifiedAt: "2026-12-02T00:00:00.000Z" });
    expect(await Promise.all(["not-read-back", "versioned", "verified"].map(stored))).toEqual(untouched);
    expect(await latestVerifiedOffsiteCopy(destination, prefix)).toEqual(new Date("2026-12-02T00:00:00.000Z"));

    const converted = await Promise.all(["read-back", "null-version"].map(stored));
    await migrate();
    expect(await Promise.all(["read-back", "null-version", "not-read-back", "versioned", "verified"].map(stored)))
      .toEqual([...converted, ...untouched]);
  });
});
