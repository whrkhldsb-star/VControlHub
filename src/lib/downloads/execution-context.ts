import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";

export const notifyLogger = createLogger("downloads-notify");

export async function loadDownloadTeamId(taskId: string): Promise<string | null> {
  const row = await prisma.downloadTask.findUnique({
    where: { id: taskId },
    select: { teamId: true },
  });
  return row?.teamId ?? null;
}

/* ── Shared server type ────────────────────────────────── */

export type DownloadServer = {
  teamId?: string | null;
  origin: string;
  agentStorageNodeId?: string;
  agentRootIdentity?: string;
  id: string;
  /** What a refusal calls it. */
  name?: string;
  host: string;
  port: number;
  username: string;
  /** With managementMode: an Agent-managed server runs the download through its Agent. */
  operatingSystem: string;
  managementMode: string;
  agentTokenHash?: string | null;
  connectionType: string;
  sshKeyId: string | null;
  password: string | null;
  hostKeySha256: string | null;
  storageNode?: { id: string; basePath: string | null } | null;
  sshKey?: { teamId?: string | null; privateKey: string; passphrase?: string } | null;
};

/** A download source (or one of its redirects) failed the public-address checks. */
export class DownloadSourceRejectedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "DownloadSourceRejectedError";
  }
}
