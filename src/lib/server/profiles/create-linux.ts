import { Prisma } from "@prisma/client";
import { serverOriginData, teamCreateData } from "@/lib/auth/team-scope";
import { lockForTransaction, acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import type { TFn } from "@/lib/i18n/core";
import { buildSshParamsFromServer } from "@/lib/ssh/client";
import { canonicalHostKeyFingerprint } from "@/lib/ssh/fingerprint";
import { requireApprovedSshHostKey, SshHostKeyApprovalRequiredError } from "@/lib/ssh/host-key";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import { normalizeServerInput } from "../config";
import { defaultStoragePath } from "../default-storage-path";
import {
  assertNoDuplicateServerHost,
  assertServerHostAllowedForSession,
  enrichServerForSession,
  getErrorMessage,
  isLocalHostLiteral,
  safeRevalidatePath,
  sessionForTeamWhere,
  verifyServerSshConnectivity,
  type ProfileSession,
} from "../service-internals";
import { probeEndpointWhere, SERVER_PROFILE_INCLUDE, type ServerProfileRecord } from "../service-profile-includes";
import type { ProfileCreate } from "../service-profile-input";
import { provisionNewServer } from "./provisioning";
import { buildPendingServer, findSshKeyForServer, type PreflightSshKey } from "./ssh-preflight";

function toStoredDirectGatewayProtocol(value: "http" | "https") {
  return value === "https" ? "HTTPS" as const : "HTTP" as const;
}

export async function createLinuxServerProfile(
  payload: ProfileCreate<"LINUX">,
  session: ProfileSession | null | undefined,
  t: TFn,
) {
  const normalized = normalizeServerInput(payload);
  await assertServerHostAllowedForSession(normalized.host, session, t);
  const onboardingWarnings: string[] = [];
  let draftReason: string | null = null;
  const teamData = session ? teamCreateData(session) : {};

  let validatedSshKey: PreflightSshKey | null = null;
  if (normalized.connectionType === "SSH_KEY") {
    if (!normalized.sshKeyId) throw new ValidationError(t("backend.server.sshKeyMethodRequiresKey"));
    validatedSshKey = await findSshKeyForServer(normalized.sshKeyId, session, t);
  }

  // Serialize create/update by host so concurrent onboarding cannot double-insert
  // the same VPS host between findFirst and server.create (no @@unique on host).
  const isLocalHost = isLocalHostLiteral(normalized.host);
  let connectivityVerified = false;
  let configuredPath = "";
  let createdStorageNodeId = "";
  // Assigned under host lock before mkdir/onboarding uses them.
  let server!: ServerProfileRecord;
  const releaseHostLock = await acquireAdvisoryLock("server-host", normalized.host.toLowerCase());
  try {
    await assertNoDuplicateServerHost({ host: normalized.host, port: normalized.port, operatingSystem: "LINUX" }, { session: sessionForTeamWhere(session) });

    const pendingServerForPreflight = buildPendingServer(normalized, validatedSshKey, teamData.teamId ?? null, session ? serverOriginData(session).origin : "PLATFORM");
    const pendingSsh = await buildSshParamsFromServer(
      { ...pendingServerForPreflight, operatingSystem: "LINUX", managementMode: pendingServerForPreflight.managementMode ?? "DIRECT", hostKeySha256: pendingServerForPreflight.hostKeySha256 ?? null },
      pendingServerForPreflight.sshKey,
    );
    let hostKeySha256: string | null = null;
    try {
      hostKeySha256 = await requireApprovedSshHostKey({
        ssh: pendingSsh,
        approvedHostKeySha256: payload.approvedHostKeySha256 || payload.hostKeySha256,
      });
      pendingServerForPreflight.hostKeySha256 = hostKeySha256;
      await verifyServerSshConnectivity(normalized, pendingServerForPreflight);
      connectivityVerified = true;
    } catch (error) {
      if (error instanceof SshHostKeyApprovalRequiredError || !payload.saveAsDraftOnConnectionFailure) {
        throw error;
      }
      hostKeySha256 = canonicalHostKeyFingerprint(payload.approvedHostKeySha256 || payload.hostKeySha256);
      draftReason = getErrorMessage(error);
      onboardingWarnings.push(t("backend.server.onboarding.sshDraft", { reason: draftReason }));
    }

    const provisionalName = normalized.name;
    configuredPath =
      normalized.storagePath ||
      (isLocalHost ? `/srv/storage/${provisionalName}` : defaultStoragePath(normalized.username));

    server = await prisma.$transaction(async (tx) => {
      const created = await tx.server.create({
        data: {
          name: normalized.name,
          host: normalized.host,
          port: normalized.port,
          username: normalized.username,
          description: normalized.description,
          tags: normalized.tags,
          policyTags: payload.policyTags,
          ...payload.billing,
          connectionType: normalized.connectionType,
          managementMode: normalized.managementMode,
          hostKeySha256,
          sshKeyId:
            normalized.connectionType === "SSH_KEY" ? normalized.sshKeyId! : null,
          password:
            normalized.connectionType === "PASSWORD" && normalized.password
              ? encryptServerPassword(normalized.password)
              : null,
          costAutoSync: normalized.costAutoSync,
          costMonthlyAmount: normalized.costMonthlyAmount ? new Prisma.Decimal(normalized.costMonthlyAmount) : null,
          costCurrency: normalized.costCurrency,
          costProvider: normalized.costProvider,
          syncTargetAuth: payload.syncTargetAuth ?? "inherit",
          enabled: connectivityVerified,
          onboardingStatus: connectivityVerified ? "READY" : "DRAFT",
          onboardingLastError: draftReason,
          directGatewayDesiredEnabled: payload.enableDirectGateway,
          directGatewayDesiredProtocol: toStoredDirectGatewayProtocol(payload.directGatewayProtocol),
          directGatewayDesiredDomain: payload.directGatewayDomain?.trim() || null,
          ...teamData,
          ...(session ? serverOriginData(session) : {}),
        },
        include: SERVER_PROFILE_INCLUDE,
      });

      // Auto-create associated storage node in the same transaction
      await lockForTransaction(tx, "storage-node-default", teamData.teamId ?? "platform");
      const defaultCount = await tx.storageNode.count({ where: { teamId: teamData.teamId ?? null, isDefault: true } });
      const storageNodeName = `${created.name} storage`;
      const createdStorageNode = await tx.storageNode.create({
        data: {
          name: storageNodeName,
          driver: isLocalHost ? "LOCAL" : "SFTP",
          basePath: configuredPath,
          isDefault: connectivityVerified && defaultCount === 0,
          serverId: isLocalHost ? null : created.id,
          directAccessMode: "PROXY",
          publicBaseUrl: null,
          hostKeySha256,
          healthStatus: connectivityVerified ? "UNKNOWN" : "UNHEALTHY",
          ...(connectivityVerified
            ? {}
            : {
                lastHealthCheckAt: new Date(),
                lastHealthError: draftReason?.slice(0, 500) ?? t("backend.server.onboarding.sshNotVerified"),
              }),
          ...(teamData.teamId !== undefined ? { teamId: teamData.teamId } : {}),
        },
      });
      createdStorageNodeId = createdStorageNode?.id ?? "";
      return created;
    });
  } finally {
    await releaseHostLock();
  }

  onboardingWarnings.push(...await provisionNewServer({
    server,
    payload,
    managementMode: normalized.managementMode,
    isLocalHost,
    connectivityVerified,
    configuredPath,
    storageNodeId: createdStorageNodeId,
    session,
    t,
  }));

  if (connectivityVerified) {
    await prisma.server.update({
      where: probeEndpointWhere(server, true),
      data: {
        onboardingStatus: onboardingWarnings.length > 0 ? "NEEDS_ATTENTION" : "READY",
        onboardingLastError: onboardingWarnings.length > 0
          ? onboardingWarnings.join(" ").slice(0, 2000)
          : null,
      },
    });
  }

  // Re-fetch to include the newly created storageNode relation (+ dialect fields)
  const refreshed = await prisma.server.findUnique({
    where: probeEndpointWhere(server, connectivityVerified),
    include: SERVER_PROFILE_INCLUDE,
  });

  if (!refreshed) throw new NotFoundError(t("backend.server.nodeNotFound"));
  safeRevalidatePath("/storage");
  safeRevalidatePath("/files");

  return {
    ...await enrichServerForSession(refreshed!, session),
    onboardingWarnings,
    draftReason,
  };
}
