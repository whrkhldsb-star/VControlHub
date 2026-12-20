import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { dockerTargetGap, listDockerInstallTargets, listDockerReadTargets } from "@/lib/docker/service";
import DockerPageClient from "./docker-page-client";

export default async function DockerPage() {
  const session = await requirePagePermission("docker:manage", { redirectTo: "/docker" });
  const canReadServers = sessionHasPermission(session, "server:read");
  const canManageHubHost = isGlobalTeamManager(session);
  const servers = canReadServers
    ? await listDockerReadTargets(session)
    : [];
  const installTargets = servers.length ? await listDockerInstallTargets(session) : [];
  const installIds = new Set(installTargets.map(s => s.id));
  const serverOptions = servers.map((s) => ({ id: s.id, name: s.name, host: s.host, canInstall: installIds.has(s.id) }));
  // With neither the hub host nor a target the page has nothing to manage: it says whether the customer lacks an
  // enabled Linux server or this account lacks access (an account that cannot read servers lacks access).
  const noTargetReason = canManageHubHost || servers.length > 0 ? undefined
    : canReadServers ? await dockerTargetGap(session) : "noAccess";
  return (
    <DockerPageClient
      initialServers={serverOptions}
      canReadDeployments={sessionHasPermission(session, "deploy:read")}
      canManageHubHost={canManageHubHost}
      noTargetReason={noTargetReason}
    />
  );
}
