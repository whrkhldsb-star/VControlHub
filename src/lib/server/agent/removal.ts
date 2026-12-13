import { prisma } from "@/lib/db";
import { AGENT_FRESH_MS } from "@/lib/ssh/agent-transport";
import { buildSshParamsFromServer, execRemoteCommand } from "@/lib/ssh/client";
import { guardedLinuxAgentRemoval, linuxAgentSelfRemoval, windowsAgentSelfRemoval } from "../agent-lifecycle-scripts";
import { executeCommandWithAgent } from "@/lib/command/agent-dispatch";
import { isNativeAgentVersion } from "../agent-version";
import { AGENT_WINDOWS_TASK_NAME } from "./constants";
import { AGENT_SSH_CLEANUP_SCRIPT, asRoot, CLEANUP_CONFIRMED } from "./host-scripts";

/** Called under the server lifecycle lock. A mode change revokes access in the profile write. */
function loadAgentForRemoval(serverId: string) {
  return prisma.server.findUnique({
    where: { id: serverId },
    include: { sshKey: { select: { teamId: true, privateKey: true, passphrase: true } } },
  });
}

type RemovalServer = NonNullable<Awaited<ReturnType<typeof loadAgentForRemoval>>>;

export function removeDeletedServerAgent(server: RemovalServer) {
  return removeAgentInstallation(server, undefined, false);
}

export async function removeAgentFromHost(serverId: string, verifiedSsh?: Awaited<ReturnType<typeof buildSshParamsFromServer>>) {
  return removeAgentInstallation(await loadAgentForRemoval(serverId), verifiedSsh, true);
}

async function removeAgentInstallation(server: RemovalServer | null, verifiedSsh: Awaited<ReturnType<typeof buildSshParamsFromServer>> | undefined, allowAgent: boolean) {
  if (!server || server.managementMode !== "AGENT") return { removed: false, cleanupSkipped: true };
  const unified = isNativeAgentVersion(server.agentVersion);
  const windows = server.operatingSystem === "WINDOWS";
  // Prefer a newly verified SSH connection to the original host. Synchronous
  // removal cannot later tear down a replacement Agent during a rapid switch.
  const hasStoredSsh = server.connectionType === "SSH_KEY"
    ? Boolean(server.sshKeyId && server.sshKey?.privateKey) : Boolean(server.password);
  if (!windows && (verifiedSsh || hasStoredSsh)) {
    try {
      // Post-delete cleanup holds the original host reservation and authenticates the saved pin.
      const ssh = verifiedSsh ?? await buildSshParamsFromServer(server, server.sshKey, allowAgent ? server.teamId : undefined);
      const script = guardedLinuxAgentRemoval(server.agentTokenHash, AGENT_SSH_CLEANUP_SCRIPT, unified);
      const result = await execRemoteCommand({ ...ssh, command: asRoot(script), timeout: 30_000 });
      if (result.exitCode === 0 && result.stdout.trim().split(/\r?\n/).at(-1) === CLEANUP_CONFIRMED) return { removed: true };
    } catch { /* The Agent may still be reachable on its outbound connection. */ }
  }
  if (allowAgent && server.agentTokenHash && server.agentLastSeenAt && Date.now() - server.agentLastSeenAt.getTime() < AGENT_FRESH_MS) {
    const command = windows ? windowsAgentSelfRemoval(AGENT_WINDOWS_TASK_NAME, server.agentTokenHash, unified)
      : linuxAgentSelfRemoval(server.agentTokenHash, unified);
    const result = await executeCommandWithAgent({
      serverId: server.id, command, timeoutMs: 15_000,
      expectedIdentity: { teamId: server.teamId, tokenHash: server.agentTokenHash, endpoint: server },
    }).catch(() => null);
    // The Agent acknowledged starting its cleanup helper, before that helper removes it.
    return { removed: false, cleanupSkipped: true, requested: result?.exitCode === 0 };
  }
  return { removed: false, cleanupSkipped: true };
}

export async function uninstallServerAgent(serverId: string) {
  const cleanup = await removeAgentFromHost(serverId);
  await prisma.server.updateMany({ where: { id: serverId, managementMode: "AGENT" }, data: { agentTokenHash: null } });
  return cleanup;
}
