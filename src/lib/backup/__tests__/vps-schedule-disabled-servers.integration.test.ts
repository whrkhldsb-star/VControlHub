// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { oneFileAtATime } from "@/test/helpers/one-file-at-a-time";
import { dispatchDueVpsBackupSchedules } from "../vps-backup-schedule-service";

/**
 * A dispatch round takes the 500 longest-due VPS backup schedules. Schedules of disabled servers are left
 * out before that batch is cut, so however many of them are due first, a live server's schedule still runs.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("VPS backup dispatch behind disabled servers", () => {
  oneFileAtATime("vps-backup-schedules");
  const prefix = `vps-disabled-${randomUUID()}`;
  const disabled = Array.from({ length: 500 }, (_, i) => `${prefix}-off-${i}`);
  const live = `${prefix}-live`;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    const server = (id: string, enabled: boolean) => ({ id, name: id, host: "192.0.2.20", username: "root", tags: [], enabled });
    await prisma.server.createMany({ data: [...disabled.map((id) => server(id, false)), server(live, true)] });
    const longAgo = Date.now() - 24 * 60 * 60_000;
    const schedule = (serverId: string, nextRunAt: Date) => ({
      serverId, name: serverId, cronExpression: "0 4 * * *", backupType: "files", paths: ["/etc"], status: "ACTIVE" as const, nextRunAt,
    });
    // Every disabled server's schedule has been due for longer than the live one's.
    await prisma.vpsBackupSchedule.createMany({ data: [
      ...disabled.map((id, i) => schedule(id, new Date(longAgo + i))),
      schedule(live, new Date(Date.now() - 60_000)),
    ] });
  });
  afterAll(async () => {
    const servers = [...disabled, live];
    await prisma.job.deleteMany({ where: { title: { startsWith: `VPS backup: ${prefix}` } } });
    await prisma.vpsBackupRecord.deleteMany({ where: { serverId: { in: servers } } });
    await prisma.vpsBackupSchedule.deleteMany({ where: { serverId: { in: servers } } });
    await prisma.server.deleteMany({ where: { id: { in: servers } } });
  });

  it("still runs a live server's schedule when more than a batch of disabled servers' schedules is due before it", async () => {
    await dispatchDueVpsBackupSchedules();
    expect(await prisma.vpsBackupRecord.count({ where: { serverId: live } })).toBe(1);
    expect(await prisma.vpsBackupSchedule.findFirstOrThrow({ where: { serverId: live } })).toMatchObject({ lastResult: "DISPATCHED", runCount: 1 });
    expect(await prisma.vpsBackupRecord.count({ where: { serverId: { in: disabled } } })).toBe(0);
  });
});
