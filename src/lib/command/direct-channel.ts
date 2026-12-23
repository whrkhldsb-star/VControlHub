/**
 * The direct execution channel of reads that are no change: the assistant's read tools, the `modify_config` preview
 * probe and the services page's list and log. Agent first, SSH fallback for Linux only. Never creates a CommandRequest.
 *
 * Windows targets are Agent-only: a Windows server that is not Agent-managed, or whose Agent did not take the
 * job, is refused here and never reaches SSH (hard termination before any fallback).
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { executeCommandWithAgent } from "./agent-dispatch";
import { buildSshParamsFromServer, execRemoteCommand } from "@/lib/ssh/client";

export type DirectChannelServer = Prisma.ServerGetPayload<{ include: { sshKey: true } }>;

export type DirectChannelResult =
  | { ok: true; transport: "agent" | "ssh"; result: { stdout: string; stderr: string; exitCode: number | null } }
  | { ok: false; error: string };

export async function runDirectServerCommand(input: {
  server: DirectChannelServer;
  command: string;
  teamId: string | null;
  /** Team scope the server was loaded under; re-checked before an SSH fallback. */
  access: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
  revalidate?: () => Promise<void>;
  locale?: Locale;
  /** Ephemerally clear ServerAgentJob.stdout right after reading (used by config probes). */
  scrubOutputAfterRead?: boolean;
}): Promise<DirectChannelResult> {
  const { server, command, signal } = input;
  const timeoutMs = input.timeoutMs ?? 60_000;
  const windows = server.operatingSystem === "WINDOWS";
  // The caller's language, else that of the request this read runs in.
  const say = (key: string, params?: Record<string, string>) => (input.locale ? t(key, input.locale, params) : t(key, params));
  if (windows && server.managementMode !== "AGENT") {
    return { ok: false, error: say("backend.ai.windowsRequiresAgent", { name: server.name }) };
  }
  let result: { stdout: string; stderr: string; exitCode: number | null } | null = null;
  if (server.managementMode === "AGENT") {
    await input.revalidate?.();
    signal?.throwIfAborted();
    result = await executeCommandWithAgent({
      serverId: server.id, command, timeoutMs,
      signal,
      expectedIdentity: { tokenHash: server.agentTokenHash, teamId: input.teamId, endpoint: server },
      ...(input.scrubOutputAfterRead ? { scrubOutputAfterRead: true } : {}),
    });
  }
  if (result) return { ok: true, transport: "agent", result };
  // Hard stop: Windows nodes have no SSH channel to fall back to.
  if (windows) {
    return { ok: false, error: say("backend.ai.windowsAgentOffline", { name: server.name }) };
  }
  const hasSshCredential = server.connectionType === "SSH_KEY"
    ? Boolean(server.sshKey?.privateKey)
    : Boolean(server.password);
  if (!hasSshCredential) {
    return { ok: false, error: say("backend.ai.agentOfflineNoSshFallback") };
  }
  if (!server.hostKeySha256?.trim()) {
    return { ok: false, error: say("backend.ssh.hostKeyNotPinned") };
  }
  if (server.managementMode === "AGENT") {
    // The Agent wait can outlive a credential rotation, transfer or access revocation.
    const current = await prisma.server.findFirst({
      where: {
        id: server.id, enabled: true, AND: [input.access], teamId: server.teamId,
        operatingSystem: server.operatingSystem, managementMode: server.managementMode,
        agentTokenHash: server.agentTokenHash, host: server.host, port: server.port,
        username: server.username, hostKeySha256: server.hostKeySha256,
        connectionType: server.connectionType, password: server.password, sshKeyId: server.sshKeyId,
        ...(server.sshKey ? { sshKey: { is: { updatedAt: server.sshKey.updatedAt } } } : {}),
      },
      select: { id: true },
    });
    if (!current) return { ok: false, error: say("backend.command.connectionChanged") };
  }
  const ssh = await buildSshParamsFromServer(server, server.sshKey, input.teamId);
  await input.revalidate?.();
  signal?.throwIfAborted();
  const remote = await execRemoteCommand({ ...ssh, command, timeout: timeoutMs, signal });
  if (!remote) return { ok: false, error: say("backend.ai.executionFailed", { error: "No execution result" }) };
  return { ok: true, transport: "ssh", result: remote };
}
