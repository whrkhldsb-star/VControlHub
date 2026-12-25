import { resolvePinnedCustomerSshHost } from "@/lib/ssh/client";
import { tcpProbe, type TcpProbeResult } from "./connectivity";

/** Tight enough to keep the health rollup quick when dozens of servers are probed at once. */
const SAMPLE_PROBE_TIMEOUT_MS = 2_000;
/** An Agent that reported this recently stands in for the probe. */
const AGENT_FRESH_MS = 90_000;

type ProbedServer = { host: string; port: number; origin: string; managementMode: string; agentLastSeenAt: Date | null };

/**
 * The TCP probe before a sample. The health collector and a server card's live check both run this one, so both tell a
 * host that does not answer (`probeStatus: "failed"`) from one that answers while SSH or the Agent fails, which
 * `isUnmanageable` judges. A fresh Agent report stands in for the probe: `probeStatus` is then absent.
 */
export async function probeBeforeSample(server: ProbedServer): Promise<TcpProbeResult & { probeStatus?: "ok" | "failed" }> {
  if (server.managementMode === "AGENT" && server.agentLastSeenAt && Date.now() - server.agentLastSeenAt.getTime() < AGENT_FRESH_MS) {
    return { ok: true };
  }
  let probe: TcpProbeResult;
  try {
    const host = server.origin === "CUSTOMER" ? await resolvePinnedCustomerSshHost(server.host) : server.host;
    probe = await tcpProbe(host, server.port, SAMPLE_PROBE_TIMEOUT_MS);
  } catch (error) {
    probe = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return { ...probe, probeStatus: probe.ok ? "ok" : "failed" };
}
