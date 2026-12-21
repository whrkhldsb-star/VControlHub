// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222030700_windows_profiles_pinned_only_on_their_drive";

/**
 * Windows profiles saved before 2026-11-22 kept the OpenSSH pin they verified only on their bound drive. The
 * migration copies it to the server when the drive points at the server's own host, which is where the terminal
 * now reads it.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("Windows profiles pinned only on their drive", () => {
  const prefix = "w5c-pin-" + randomUUID().slice(0, 8);
  const cases = ["a-drive-only", "b-same-host-other-case", "c-other-host", "d-both-differ", "e-linux"] as const;
  const id = (name: string) => `${prefix}-${name}`;
  // The statement runs over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { servers: `id LIKE '${prefix}-%'` });
  const pins = async () => Object.fromEntries((await prisma.server.findMany({ where: { id: { startsWith: prefix } }, orderBy: { id: "asc" } }))
    .map(row => [row.id.slice(prefix.length + 1), row.hostKeySha256]));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    const server = (name: string, operatingSystem: string, hostKeySha256: string | null) => ({
      id: id(name), name: id(name), host: `${name}.example.test`, port: 3389, username: "Administrator", operatingSystem, hostKeySha256,
    });
    await prisma.server.createMany({ data: [
      server("a-drive-only", "WINDOWS", null),
      server("b-same-host-other-case", "WINDOWS", null),
      server("c-other-host", "WINDOWS", null),
      server("d-both-differ", "WINDOWS", "SHA256:server"),
      server("e-linux", "LINUX", null),
    ] });
    const drive = (name: string, hostKeySha256: string, host: string | null = null) => ({
      id: id(name), name: id(name), driver: "SFTP" as const, basePath: "C:/data", serverId: id(name), port: 22, username: "sftp", hostKeySha256, host,
    });
    await prisma.storageNode.createMany({ data: [
      drive("a-drive-only", "SHA256:a"),
      drive("b-same-host-other-case", "SHA256:b", "B-SAME-HOST-OTHER-CASE.example.test"),
      drive("c-other-host", "SHA256:c", "elsewhere.example.test"),
      drive("d-both-differ", "SHA256:drive"),
      drive("e-linux", "SHA256:e"),
    ] });
  });
  afterAll(async () => {
    await prisma.storageNode.deleteMany({ where: { id: { in: cases.map(id) } } });
    await prisma.server.deleteMany({ where: { id: { in: cases.map(id) } } });
    await prisma.$disconnect();
  });

  it("copies the drive's pin to the server only for a drive on the server's own host", async () => {
    await migrate();
    const migrated = await pins();
    expect(migrated).toEqual({
      "a-drive-only": "SHA256:a",
      "b-same-host-other-case": "SHA256:b",
      "c-other-host": null,
      "d-both-differ": "SHA256:server",
      "e-linux": null,
    });
    await migrate();
    expect(await pins()).toEqual(migrated);
  });
});
