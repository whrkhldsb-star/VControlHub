// @vitest-environment node
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { sampledEndpoint, sampledServerScope, type HealthEndpoint, type ServerHealth } from "@/lib/monitoring";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { summarizeHealth, visibleHealthOverview } from "../service-collect";
import { snapshotHealthOverview } from "../service-metrics";

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("checks a fleet beyond the bind limit against current hosts and grants", async () => {
  assertDisposableTestDatabase();
  const teamId = randomUUID(), other = randomUUID(), archived = randomUUID();
  await prisma.team.createMany({ data: [teamId, other, archived].map(id => ({
    id, name: id, slug: id, deletedAt: id === archived ? new Date() : null,
  })) });
  const endpoint: HealthEndpoint = {
    teamId, enabled: true, host: "localhost", port: 22, username: "test", hostKeySha256: null,
    managementMode: "AGENT", agentTokenHash: "sampled-token",
  };
  const actual = [
    { id: "visible" }, { id: "denied" }, { id: "disabled", enabled: false },
    { id: "moved", teamId: other }, { id: "retired", teamId: archived },
    { id: "renamed", host: "new-host" }, { id: "replaced", agentTokenHash: null },
    { id: "repinned", hostKeySha256: "different" }, { id: "unbound" },
  ];
  await prisma.server.createMany({ data: actual.map(row => ({ ...endpoint, ...row, name: row.id, tags: [] })) });
  await prisma.user.create({ data: {
    id: teamId, username: teamId, passwordHash: "unused", serverAccess: { create: { serverId: "denied", canRead: false } },
  } });
  const session: SessionPayload = { userId: teamId, username: teamId, roles: [], currentTeamId: teamId, mustChangePassword: false };
  const sample = (serverId: string): ServerHealth => ({
    serverId, serverName: serverId, host: endpoint.host, enabled: true, status: "offline", lastCheck: new Date().toISOString(),
    [sampledEndpoint]: serverId === "unbound" ? undefined : { ...endpoint, teamId: serverId === "retired" ? archived : teamId },
  });
  const existing = actual.map(row => sample(row.id));
  await expect(snapshotHealthOverview(summarizeHealth(existing))).resolves.toEqual({ count: 3 });
  expect((await prisma.serverMetricLatest.findMany({ orderBy: { serverId: "asc" } })).map(row => row.serverId))
    .toEqual(["denied", "unbound", "visible"]);
  const fleet = [...existing, ...Array.from({ length: 7_300 }, (_, n) => sample("missing-" + n))];
  expect(sampledServerScope(fleet).values).toHaveLength(1);
  const visible = await visibleHealthOverview(session, summarizeHealth(fleet));
  expect(visible.servers.map(server => server.serverId)).toEqual(["visible", "unbound"]);
  expect(JSON.stringify(visible)).not.toContain("sampled-token");
});
