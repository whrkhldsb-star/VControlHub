import { Prisma } from "@prisma/client";
import { DB_UTC_NOW } from "@/lib/db/utc-now";
import { AGENT_PENDING_GRACE_MS } from "./constants";

/**
 * A claimed job's receipt (its result, or the acknowledgement of a request to stop it) can come only over the
 * credential that claimed it: the hub takes reports from the server's current credential alone, and an Agent
 * keeps its journal per credential. Once the server holds another credential, nothing more arrives for the job.
 * It keeps its unknown outcome and stops holding up a handover, the server's deletion and retention.
 */
export function receiptCredential(server: { managementMode: string; agentTokenHash: string | null }) {
  return server.managementMode === "AGENT" ? server.agentTokenHash : null;
}

/** A known claimant may still send a late receipt after an administrator releases the job. */
export function claimCredentialWhere(credential: string) {
  // compat(remove by 2027-06-30): rollback writers omit the digest. Rotation binds it to the outgoing credential.
  return { OR: [{ claimTokenHash: credential }, { claimTokenHash: null, outcomeResolvedAt: null }] };
}

/** Jobs of the server still owed a receipt by `credential`: claimed, or asked to stop and not yet acknowledged. */
export function awaitingReceiptWhere(serverId: string, credential: string) {
  return {
    serverId,
    ...claimCredentialWhere(credential),
    outcomeResolvedAt: null,
    completedAt: null,
    status: { in: ["CLAIMED", "CANCELLED"] },
  } satisfies Prisma.ServerAgentJobWhereInput;
}

const claimWindowOpen = Prisma.sql`j."createdAt" + (j."timeoutMs" + ${AGENT_PENDING_GRACE_MS}) * interval '1 millisecond' > ${DB_UTC_NOW}`;
const reportableByCredential = Prisma.sql`(
  j."completedAt" IS NULL
  AND s."managementMode" = 'AGENT' AND s."agentTokenHash" IS NOT NULL
  AND (j."claimTokenHash" IS NULL OR j."claimTokenHash" = s."agentTokenHash")
)`;

/**
 * SQL over `server_agent_jobs j JOIN servers s`: the job can still change without an administrator, because an
 * Agent may claim it within its claim window, or because the credential that claimed it may still report it.
 */
export const AGENT_JOB_STILL_ACTIVE = Prisma.sql`(
  j."outcomeResolvedAt" IS NULL AND (
    (j.status = 'PENDING' AND ${claimWindowOpen}) OR (j.status IN ('CLAIMED', 'CANCELLED') AND ${reportableByCredential})
  )
)`;

/**
 * The complement of AGENT_JOB_STILL_ACTIVE: finished, or never to change again. Spelled out per status, so the
 * status index can serve a scan for old rows.
 */
export const AGENT_JOB_SETTLED = Prisma.sql`(
  j."outcomeResolvedAt" IS NOT NULL OR j.status IN ('COMPLETED', 'FAILED') OR (j.status = 'PENDING' AND NOT ${claimWindowOpen})
  OR (j.status IN ('CLAIMED', 'CANCELLED') AND NOT ${reportableByCredential})
)`;
