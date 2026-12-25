import type { SessionPayload } from "@/lib/auth/session";
import { config } from "@/lib/config/env";
import { listDockerInstallTargets } from "@/lib/docker/service";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { getRemoteApps } from "./app-source-sync";
import { serviceCatalogView } from "./catalog-view";
import { getDockerEnvironmentStatusFor, getRemoteUsedPorts } from "./docker-cli";
import { cachedProbe, dockerStatusCache, usedPortsCache } from "./route-probe-cache";
import { getUsedPorts, listQuickServices } from "./service";
import { quickServiceEndpointFingerprint, type quickServiceRemoteTarget } from "./target-identity";
import { HUB_HOST_INSTANCE_KEY } from "@/lib/job/quick-service-target";

const USED_PORTS_TTL_MS = 15_000;
const DOCKER_STATUS_TTL_MS = 45_000;

/**
 * How many variables a stored environment holds. The column is JSON text:
 * counted with Object.keys it gave the length of that text ("{}" was 2).
 */
function countEnvKeys(envJson: unknown): number {
  try {
    const parsed: unknown = typeof envJson === "string" ? JSON.parse(envJson) : envJson;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed).length : 0;
  } catch {
    return 0;
  }
}

/** First load for an operator who must choose a server before seeing any installed services. */
export async function getQuickServiceInstallTargets(session: SessionPayload) {
  return {
    catalog: [], remoteCatalog: [], installed: [], usedPorts: [], docker: null,
    servers: await listDockerInstallTargets(session),
    selectedServerId: null, instanceKey: null, hubHostDenied: true,
    publicHost: config.app.publicQuickServiceHost ?? null,
  };
}

export async function getQuickServiceCatalog(session: SessionPayload, remote?: ReturnType<typeof quickServiceRemoteTarget>) {
  const instanceKey = remote?.serverId ?? HUB_HOST_INSTANCE_KEY;
  const rows = await listQuickServices(instanceKey, remote?.expectedTeamId ?? null);
  // The stored environment includes generated passwords. Only its key count is public.
  const installed = rows.map(({ envJson, ...row }) => ({ ...row, envKeyCount: countEnvKeys(envJson) }));
  const { localCatalog, remoteCatalog } = serviceCatalogView(installed, await getRemoteApps(), "install");

  // Polling tabs share probes only for the same tenant and pinned endpoint.
  const probeKey = JSON.stringify([instanceKey, remote?.expectedTeamId, remote && quickServiceEndpointFingerprint(remote.endpoint)]);
  // Docker guidance is localized. Concurrent readers may use different languages on one endpoint.
  const statusKey = `${probeKey}:${await getServerLocale()}`;
  const [usedPorts, docker, servers] = await Promise.all([
    cachedProbe(usedPortsCache, probeKey, USED_PORTS_TTL_MS, () => (remote ? getRemoteUsedPorts(remote).catch(() => []) : getUsedPorts())),
    cachedProbe(dockerStatusCache, statusKey, DOCKER_STATUS_TTL_MS, () => getDockerEnvironmentStatusFor(remote ?? { kind: "local" })),
    listDockerInstallTargets(session),
  ]);
  return {
    catalog: localCatalog, remoteCatalog, installed, usedPorts, docker, servers,
    selectedServerId: remote?.serverId ?? null, instanceKey,
    publicHost: config.app.publicQuickServiceHost ?? null,
  };
}
