// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import type { ServerHealth } from "@/lib/monitoring";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { withSampleTiming } from "../fleet-sample-timing";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("node sample timing", () => {
  const id = randomUUID();
  const session: TeamSession = { userId: "operator", roles: ["admin"], currentTeamId: null };
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 5, 0, minute));
  const failed: ServerHealth = {
    serverId: id, serverName: id, host: "127.0.0.1", status: "offline", enabled: true, lastCheck: at(32).toISOString(),
  };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.server.create({ data: { id, name: id, host: failed.host, port: 1, username: "root", tags: [] } });
    await prisma.metricSnapshot.createMany({ data: [0, 5, 10, 15, 25, 30].map(minute => ({
      serverId: id, createdAt: at(minute), isOnline: minute === 5, cpuUsage: 1, intervalSeconds: minute === 25 ? null : 300,
    })) });
  });

  afterAll(async () => {
    await prisma.server.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("starts again after a missing sample and keeps the last successful host timestamp", async () => {
    const visible = [{ id, metricLatest: { metricsAt: at(4), intervalSeconds: 300 } }];
    const [row] = await withSampleTiming(session, [failed], visible);
    expect(row).toMatchObject({ lastSampleAt: at(4).toISOString(), failedSince: at(25).toISOString(), samplingIntervalSeconds: 300 });
    expect(await withSampleTiming(session, [failed], [])).toEqual([]);
  });

  it("uses retained history without a latest row and never bridges a gap to the current failure", async () => {
    const [row] = await withSampleTiming(session, [{ ...failed, lastCheck: at(40).toISOString() }], [{ id, metricLatest: null }]);
    expect(row?.lastSampleAt).toBe(at(5).toISOString());
    expect(row?.failedSince).toBeUndefined();
  });
});
