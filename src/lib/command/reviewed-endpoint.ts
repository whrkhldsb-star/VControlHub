/**
 * Frozen endpoint identity of the targets of an AI command card.
 *
 * A card names servers by id, and the person reviews what they see of those servers when it is proposed. Editing a
 * server row (its host, port, login, credential, management channel, Agent, operating system or customer) would
 * otherwise repoint an already reviewed command at another machine. The proposal freezes one fingerprint per ordered
 * target, and every path that turns the card into a command request re-reads the target rows FOR SHARE inside the
 * command request's transaction and refuses (a new proposal is needed) unless each still matches.
 *
 * The SSH host key is part of the identity once it is pinned: a key pinned after the proposal (first contact) is
 * accepted, a pinned key that changed is not.
 */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";

import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

export const HOSTED_ENDPOINT_SELECT = {
  id: true,
  host: true,
  port: true,
  username: true,
  connectionType: true,
  sshKeyId: true,
  managementMode: true,
  agentTokenHash: true,
  operatingSystem: true,
  teamId: true,
  hostKeySha256: true,
} as const;

export type HostedEndpointRow = {
  id: string;
  host: string;
  port: number;
  username: string;
  connectionType: string;
  sshKeyId: string | null;
  managementMode: string;
  agentTokenHash: string | null;
  operatingSystem: string;
  teamId: string | null;
  hostKeySha256: string | null;
};

/** The fingerprint of the row a proposal resolved (missing fields count as absent, never as a match). */
export function hostedEndpointFingerprint(row: Partial<HostedEndpointRow> & { id: string }): string {
  const identity = [
    "v1", row.id, row.host ?? null, row.port === undefined || row.port === null ? null : Number(row.port), row.username ?? null,
    row.connectionType === undefined || row.connectionType === null ? null : String(row.connectionType), row.sshKeyId ?? null,
    row.managementMode === undefined || row.managementMode === null ? null : String(row.managementMode), row.agentTokenHash ?? null,
    String(row.operatingSystem ?? "LINUX"), row.teamId ?? null, row.hostKeySha256 ?? null,
  ];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

/** True when the row still is the reviewed endpoint (a host key first pinned after the review is accepted). */
export function hostedEndpointMatches(frozen: string, row: HostedEndpointRow): boolean {
  if (frozen === hostedEndpointFingerprint(row)) return true;
  return row.hostKeySha256 !== null && frozen === hostedEndpointFingerprint({ ...row, hostKeySha256: null });
}

export function parseEndpointFingerprints(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && /^[0-9a-f]{64}$/.test(item)) ? value : null;
}

export function hostedEndpointChangedError() {
  return new BusinessError(t("backend.ai.automationProposalChanged"));
}

/**
 * Re-read the card's ordered targets FOR SHARE inside the command request's transaction and require every one to
 * be the endpoint that was reviewed. The share locks hold the rows until the request (and, for an approval, its
 * endpoint receipts) commit, so no server edit can land between this check and the commit. Cards proposed before
 * fingerprints were recorded cannot be verified and are refused (fail closed: ask for a new proposal).
 */
export async function assertReviewedEndpoints(
  tx: Prisma.TransactionClient,
  targets: string[],
  frozen: string[] | null,
): Promise<void> {
  if (targets.length === 0 || !frozen || frozen.length !== targets.length) throw hostedEndpointChangedError();
  const rows = await tx.$queryRaw<HostedEndpointRow[]>`
    SELECT id, host, port, username, "connectionType"::text AS "connectionType", "sshKeyId",
      "managementMode"::text AS "managementMode", "agentTokenHash", "operatingSystem", "teamId", "hostKeySha256"
    FROM servers WHERE enabled AND id IN (${Prisma.join(targets)}) ORDER BY id FOR SHARE`;
  const byId = new Map((Array.isArray(rows) ? rows : []).map((row) => [row.id, row]));
  targets.forEach((id, index) => {
    const row = byId.get(id);
    if (!row || !hostedEndpointMatches(frozen[index]!, row)) throw hostedEndpointChangedError();
  });
}
