// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { sampledEndpoint, type HealthEndpoint } from "@/lib/health/sample-binding";
import type { LatestMetricInput } from "@/lib/public-status/latest-writer";
import { updateServerAgentHeartbeat } from "../agent/heartbeat";

const { server, writeLatestMetrics } = vi.hoisted(() => ({
  server: { findUnique: vi.fn(), updateMany: vi.fn(), updateManyAndReturn: vi.fn() },
  writeLatestMetrics: vi.fn<(samples: LatestMetricInput[]) => Promise<number>>(),
}));

vi.mock("@/lib/db", () => ({ prisma: { server } }));
vi.mock("@/lib/public-status/latest-writer", () => ({ writeLatestMetrics }));
vi.mock("@/lib/ssh/client", () => ({ buildSshParamsFromServer: vi.fn(), execRemoteCommand: vi.fn() }));

const identity = { serverId: "srv1", agentTokenHash: "original" };
const endpoint: HealthEndpoint = {
  teamId: "customer", enabled: true, host: "agent.example", port: 22, username: "agent",
  hostKeySha256: null, managementMode: "AGENT", agentTokenHash: identity.agentTokenHash,
};
const validMetrics = "===CPU===\n2\n0 0 0\n10 20\n===MEM===\n1024 512 512\n";

beforeEach(() => {
  vi.resetAllMocks();
  server.findUnique.mockResolvedValue({
    agentLastSeenAt: new Date(), agentVersion: "1", agentCapabilities: ["metrics"], agentLastError: null,
  });
  server.updateMany.mockResolvedValue({ count: 0 });
});

it.each([
  { metricsRaw: validMetrics, online: true },
  { metricsRaw: "incomplete", online: false },
])("binds the latest verdict (online=$online) to the exact row that accepted the heartbeat", async ({ metricsRaw, online }) => {
  server.updateManyAndReturn.mockResolvedValue([endpoint]);
  // A concurrent transfer or token rotation can make the latest-writer join match zero rows.
  writeLatestMetrics.mockResolvedValue(0);

  await expect(updateServerAgentHeartbeat({ ...identity, metricsRaw })).resolves.toBe(true);

  expect(server.updateManyAndReturn).toHaveBeenCalledWith({
    where: { id: identity.serverId, managementMode: "AGENT", agentTokenHash: identity.agentTokenHash },
    data: expect.objectContaining({ agentMetricsRaw: metricsRaw, agentMetricsAt: expect.any(Date) }),
    select: Object.fromEntries(Object.keys(endpoint).map(key => [key, true])),
  });
  expect(server.findUnique).toHaveBeenCalledOnce();
  expect(writeLatestMetrics).toHaveBeenCalledOnce();
  const sample = writeLatestMetrics.mock.calls[0]![0][0]!;
  expect(sample[sampledEndpoint]).toEqual(endpoint);
  expect(sample).toMatchObject({ serverId: identity.serverId, online });
  if (online) expect(sample.metrics?.source).toBe("agent");
  else expect(sample.offlineReason).toBe("collect_failed");
});

it("rejects a token rotated before the metrics update and publishes no verdict", async () => {
  server.updateManyAndReturn.mockResolvedValue([]);
  await expect(updateServerAgentHeartbeat({ ...identity, metricsRaw: validMetrics })).resolves.toBe(false);
  expect(writeLatestMetrics).not.toHaveBeenCalled();
  expect(server.updateMany).not.toHaveBeenCalled();
});
