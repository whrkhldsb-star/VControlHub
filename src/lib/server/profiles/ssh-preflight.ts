import { Prisma } from "@prisma/client";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import { requireApprovedSshHostKey } from "@/lib/ssh/host-key";
import { isRecord } from "@/lib/type-guards";
import type { TFn } from "@/lib/i18n/core";
import { encryptServerPassword, SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import type { normalizeServerInput } from "../config";
import { sessionForTeamWhere, type ProfileSession, type ServerWithRelations } from "../service-internals";

/** Only fingerprint discovery precedes authentication. A login failure has its own diagnosis. */
export async function requireProfileHostKey(input: Parameters<typeof requireApprovedSshHostKey>[0], t: TFn) {
  try {
    return await requireApprovedSshHostKey(input);
  } catch (error) {
    if (!isRecord(error)) throw error;
    const target = { host: input.ssh.host, port: input.ssh.port ?? 22 };
    if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") {
      throw new ValidationError(t("backend.server.probe.dns", target), { field: "host" });
    }
    if (error.code === "ECONNREFUSED") throw new BusinessError(t("backend.server.probe.refused", target));
    if (error.code === "ETIMEDOUT" || error.level === "client-timeout") {
      throw new BusinessError(t("backend.server.probe.timeout", target));
    }
    throw error;
  }
}

const SSH_KEY_PREFLIGHT_SELECT = {
  id: true,
  name: true,
  fingerprint: true,
  publicKey: true,
  ...SSH_KEY_CREDENTIAL_SELECT,
  createdAt: true,
} as const;

export type PreflightSshKey = {
  id: string;
  name: string;
  fingerprint?: string | null;
  publicKey?: string | null;
  teamId: string | null;
  privateKey?: string | null;
  passphrase?: string | null;
  createdAt?: Date | string;
};

/** The SSH key a server will connect with, scoped to the caller's team. */
export async function findSshKeyForServer(sshKeyId: string, session: ProfileSession | null | undefined, t: TFn): Promise<PreflightSshKey> {
  const scope = sessionForTeamWhere(session);
  const key = scope
    ? await prisma.sshKey.findFirst({ where: { id: sshKeyId, ...activeCustomerTeamWhere(scope) }, select: SSH_KEY_PREFLIGHT_SELECT })
    : await prisma.sshKey.findUnique({ where: { id: sshKeyId }, select: SSH_KEY_PREFLIGHT_SELECT });
  if (!key) throw new NotFoundError(t("backend.server.sshKeyNotFound"));
  return key;
}

/** Unsaved server used to verify the host key and SSH login before create. */
export function buildPendingServer(
  normalized: ReturnType<typeof normalizeServerInput>,
  sshKey: PreflightSshKey | null,
  teamId: string | null,
  origin: "PLATFORM" | "CUSTOMER",
): ServerWithRelations {
  return {
    id: "__pending__",
    teamId,
    // The origin the row will be saved with: a customer host is dialled through
    // its pinned public IP during the preflight too (buildSshParamsFromServer),
    // not re-resolved after assertServerHostAllowedForSession checked it.
    origin,
    name: normalized.name,
    host: normalized.host,
    port: normalized.port,
    username: normalized.username,
    description: normalized.description ?? null,
    tags: normalized.tags,
    enabled: true,
    // Windows nodes are created elsewhere (createWindowsServerProfile).
    operatingSystem: "LINUX",
    connectionType: normalized.connectionType,
    managementMode: normalized.managementMode,
    sshKeyId:
      normalized.connectionType === "SSH_KEY" ? normalized.sshKeyId! : null,
    password:
      normalized.connectionType === "PASSWORD" && normalized.password
        ? encryptServerPassword(normalized.password)
        : null,
    sshKey: normalized.connectionType === "SSH_KEY" ? sshKey : null,
    costAutoSync: normalized.costAutoSync,
    costMonthlyAmount: normalized.costMonthlyAmount ? new Prisma.Decimal(normalized.costMonthlyAmount) : null,
    costCurrency: normalized.costCurrency,
    hostKeySha256: null,
    costProvider: normalized.costProvider,
    costLastSyncedAt: null,
    storageNode: null,
    commandTargets: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}
