// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { PLATFORM_RECEIPT_PREFIX } from "@/lib/settings/internal-keys";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222031500_offsite_receipts_naming_the_null_version";

/**
 * A copy written while its bucket's versioning was off has no version of its own; the store calls it "null". Releases
 * before 2026-12-13 stored that literal (or an empty header) as the version id of VPS records and platform receipts.
 * The migration records no version for them, so readers take a stored version id as it is.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("offsite receipts naming the null version", () => {
  const id = `w5c2-null-version-${randomUUID()}`;
  const plain = `${id}-plain`;
  const receiptKey = (name: string) => `${PLATFORM_RECEIPT_PREFIX}${id}-${name}`;
  // Other settings are not JSON: the statement must never read them as such.
  const migrate = () => applyMigrationSql(MIGRATION, {
    vps_backup_records: `"serverId" = '${id}'`,
    settings: `"key" LIKE '${PLATFORM_RECEIPT_PREFIX}${id}-%' OR "key" = '${plain}'`,
  });
  const state = async () => ({
    records: Object.fromEntries((await prisma.vpsBackupRecord.findMany({ where: { serverId: id } }))
      .map(row => [row.id.slice(id.length + 1), row.offsiteVersionId])),
    receipts: Object.fromEntries((await prisma.setting.findMany({ where: { key: { startsWith: `${PLATFORM_RECEIPT_PREFIX}${id}-` } } }))
      .map(row => [row.key.slice(`${PLATFORM_RECEIPT_PREFIX}${id}-`.length), JSON.parse(row.value)])),
    plain: (await prisma.setting.findUniqueOrThrow({ where: { key: plain } })).value,
  });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.server.create({ data: { id, name: id, host: "null-version.invalid", username: "fixture" } });
  });
  afterAll(async () => {
    await prisma.vpsBackupRecord.deleteMany({ where: { serverId: id } });
    await prisma.setting.deleteMany({ where: { OR: [{ key: { startsWith: `${PLATFORM_RECEIPT_PREFIX}${id}-` } }, { key: plain }] } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("record no version for the literal and the empty id, and keep real versions and everything else", async () => {
    const version = "3HL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY";
    await prisma.vpsBackupRecord.createMany({ data: [["literal", "null"], ["empty", ""], ["versioned", version], ["unversioned", null]]
      .map(([name, offsiteVersionId]) => ({ id: `${id}-${name}`, serverId: id, backupType: "full", status: "COMPLETED", offsiteKey: `vch/${name}`, offsiteVersionId })) });
    const receipt = (versionId: string | null) => ({ destination: "s3://b", key: "vch/platform.gz", type: "DATABASE", versionId, uploadedAt: "2026-12-01T00:00:00.000Z", etag: "e" });
    await prisma.setting.createMany({ data: [
      ...[["literal", "null"], ["empty", ""], ["versioned", version], ["unversioned", null]]
        .map(([name, versionId]) => ({ key: receiptKey(name!), value: JSON.stringify(receipt(versionId ?? null)) })),
      { key: plain, value: "Asia/Shanghai" },
    ] });

    await migrate();
    const migrated = await state();
    expect(migrated).toEqual({
      records: { literal: null, empty: null, versioned: version, unversioned: null },
      receipts: { literal: receipt(null), empty: receipt(null), versioned: receipt(version), unversioned: receipt(null) },
      plain: "Asia/Shanghai",
    });
    await migrate();
    expect(await state()).toEqual(migrated);
  });
});
