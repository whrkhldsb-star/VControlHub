// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { countActiveFileProxies } from "../service-deletion-impact";

const MIGRATION = "20261222030500_file_proxies_stopped_without_confirmation";

/**
 * Releases before 2026-11-21 could record a file proxy as stopped when its SSH stop had failed, keeping the process
 * id or a live token. The migration marks such a row as one that may still run; the hub then reads the status alone.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("file proxies recorded as stopped without a confirmed stop", () => {
  const ids = ["pid", "token", "expired", "confirmed"].map(kind => `w5c-proxy-${kind}-${randomUUID().slice(0, 8)}`);
  // The statement runs over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { server_file_proxies: `"serverId" IN (${ids.map(id => `'${id}'`).join(", ")})` });
  const statuses = async () => (await prisma.serverFileProxy.findMany({ where: { serverId: { in: ids } }, orderBy: { serverId: "asc" } }))
    .map(row => [row.serverId.split("-")[2], row.status, row.pid, row.accessToken]);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.server.createMany({ data: ids.map(id => ({ id, name: id, host: `${id}.invalid`, username: "fixture" })) });
  });
  afterAll(async () => {
    await prisma.server.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  it("marks the ones that may still run, which then block deletion until a confirmed stop", async () => {
    const [pid, token, expired, confirmed] = ids as [string, string, string, string];
    const stopped = { proxyType: "python_http", port: 0, status: "stopped" };
    await prisma.serverFileProxy.createMany({ data: [
      { ...stopped, serverId: pid, pid: 4242 },
      { ...stopped, serverId: token, accessToken: "live-token", expiresAt: new Date(Date.now() + 3_600_000) },
      // A token that ran out with no process left: nothing can still serve it.
      { ...stopped, serverId: expired, accessToken: "old-token", expiresAt: new Date(Date.now() - 3_600_000) },
      { ...stopped, serverId: confirmed },
    ] });

    await migrate();
    const migrated = await statuses();
    expect(migrated).toEqual([
      ["confirmed", "stopped", null, null],
      ["expired", "stopped", null, "old-token"],
      ["pid", "error", 4242, null],
      ["token", "error", null, "live-token"],
    ]);
    await migrate();
    expect(await statuses()).toEqual(migrated);
    expect(await Promise.all(ids.map(id => countActiveFileProxies(id, prisma)))).toEqual([1, 1, 0, 0]);
  });
});
