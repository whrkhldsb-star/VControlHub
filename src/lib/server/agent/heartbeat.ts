import { sampledEndpoint, type HealthEndpoint } from "@/lib/monitoring";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { writeLatestMetrics } from "@/lib/public-status/latest-writer";
import { normalizeServerMetrics } from "@/lib/public-status/normalize";
import { SSH_ENDPOINT_IDENTITY_SELECT } from "@/lib/ssh/server-connection-select";
import { isUsableMonitorOutput, parseMonitorScriptOutput } from "../monitor";
import { AGENT_CAPABILITIES, AGENT_HEARTBEAT_WRITE_INTERVAL_MS, AGENT_METRICS_INTERVAL_SECONDS } from "./constants";
import { activatePendingAgent } from "./identity";

const logger = createLogger("server-agent");

export async function updateServerAgentHeartbeat(input: {
  serverId: string;
  agentTokenHash: string;
  version?: string;
  capabilities?: string[];
  metricsRaw?: string;
  error?: string | null;
}) {
  const now = new Date();
  const version = input.version?.slice(0, 64);
  const lastError = input.error?.slice(0, 1000) || null;
  // An idle Agent polls every 5 s; rewriting the wide servers row (credential
  // columns included) on each poll bloated the table. Only a changed
  // fact, a metrics report, or a 30 s old heartbeat touches the row.
  const identity = { id: input.serverId, managementMode: "AGENT" as const, agentTokenHash: input.agentTokenHash };
  const readCurrent = () => prisma.server.findUnique({
    where: identity,
    select: { agentLastSeenAt: true, agentVersion: true, agentCapabilities: true, agentLastError: true },
  });
  let current = await readCurrent();
  if (!current && version) {
    const activation = await activatePendingAgent(input.serverId, input.agentTokenHash, version);
    if (activation === "draining") return activation;
    if (activation) current = await readCurrent();
  }
  if (!current) return false;
  // Preserve previously reported capabilities when a lightweight job heartbeat omits them
  // so Windows or feature-scoped agents are not overwritten with the Linux default set.
  const capabilities = (
    input.capabilities ?? (current.agentCapabilities.length > 0 ? current.agentCapabilities : [...AGENT_CAPABILITIES])
  ).slice(0, 20);
  const heartbeatFresh = current.agentLastSeenAt ? now.getTime() - current.agentLastSeenAt.getTime() < AGENT_HEARTBEAT_WRITE_INTERVAL_MS : false;
  const unchanged = heartbeatFresh
    && (version === undefined || current.agentVersion === version)
    && current.agentLastError === lastError
    && current.agentCapabilities.length === capabilities.length
    && current.agentCapabilities.every((item, index) => item === capabilities[index]);
  const data = { agentLastSeenAt: now, agentVersion: version, agentCapabilities: capabilities, agentLastError: lastError };
  const metricsRaw = input.metricsRaw?.slice(0, 64_000);
  let endpoint: HealthEndpoint | undefined;
  if (metricsRaw) {
    // A later read could bind this sample to the new owner or a replacement Agent.
    [endpoint] = await prisma.server.updateManyAndReturn({
      where: identity,
      data: { ...data, agentMetricsRaw: metricsRaw, agentMetricsAt: now },
      select: { teamId: true, enabled: true, ...SSH_ENDPOINT_IDENTITY_SELECT },
    });
    if (!endpoint) return false;
  } else if (!unchanged) {
    const written = await prisma.server.updateMany({ where: identity, data });
    if (!written.count) return false;
  }
  // A Windows node is created "needs attention" until its Agent is in place
  // (there is no SSH check to run). Its first heartbeat is that proof; the
  // node stayed unselectable as a command target without it.
  await prisma.server.updateMany({
    where: { ...identity, operatingSystem: "WINDOWS", onboardingStatus: "NEEDS_ATTENTION" },
    data: { onboardingStatus: "READY", onboardingLastError: null },
  });
  if (metricsRaw && endpoint) await recordAgentLatestMetrics(input.serverId, metricsRaw, now, endpoint);
  return true;
}

/**
 * Normalised copy of an Agent report for the status board. An unusable
 * report is recorded as a collection failure, not as zeros; a failed write
 * only logs, the heartbeat itself has already been stored.
 */
async function recordAgentLatestMetrics(serverId: string, raw: string, at: Date, endpoint: HealthEndpoint) {
  try {
    const metrics = parseMonitorScriptOutput(raw);
    const sample = { serverId, [sampledEndpoint]: endpoint, checkedAt: at, intervalSeconds: AGENT_METRICS_INTERVAL_SECONDS };
    await writeLatestMetrics([
      isUsableMonitorOutput(raw, metrics)
        ? {
            ...sample,
            online: true,
            metrics: { sampledAt: at, source: "agent", values: normalizeServerMetrics(metrics) },
          }
        : { ...sample, online: false, offlineReason: "collect_failed" },
    ]);
  } catch (error) {
    logger.warn("agent latest metric upsert failed", { serverId, error: error instanceof Error ? error.message : String(error) });
  }
}
