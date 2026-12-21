// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222020500_offsite_deletions_of_the_null_version";

/**
 * Earlier releases recorded pending deletions for the "null" version of an object written without versioning, which
 * names no object; retention dropped them when it met them. The migration drops them all and keeps every other intent.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("offsite deletions of the null version (PostgreSQL)", () => {
  const destination = `w5b-intents-${randomUUID()}`;
  const intent = (name: string, versionId: string | null) => ({
    destination, intentKey: `${destination}.${name}`, objectKey: `vcontrolhub-backups/2026-12-01/${name}.gz`, versionId,
  });
  const remaining = async () => (await prisma.offsiteBackupPendingDeletion.findMany({ where: { destination }, orderBy: { intentKey: "asc" } }))
    .map((row) => [row.intentKey.slice(destination.length + 1), row.versionId]);
  const migrate = () => applyMigrationSql(MIGRATION, { offsite_backup_pending_deletions: `"destination" = '${destination}'` });

  beforeAll(() => assertDisposableTestDatabase());
  afterAll(async () => {
    await prisma.offsiteBackupPendingDeletion.deleteMany({ where: { destination } });
    await prisma.$disconnect();
  });

  it("drops the intents for the null version and keeps the version and object intents", async () => {
    await prisma.offsiteBackupPendingDeletion.createMany({ data: [
      intent("literal-null", "null"), intent("empty", ""), intent("version", "3HL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY"), intent("object", null),
    ] });

    await migrate();
    expect(await remaining()).toEqual([["object", null], ["version", "3HL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY"]]);

    await migrate();
    expect(await remaining()).toEqual([["object", null], ["version", "3HL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY"]]);
  });
});
