import type { ActorType, AuditSeverity, Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { toJsonDto } from "@/lib/format/bigint-json";
import { createLogger } from "@/lib/logging";
import { stripNulDeep } from "@/lib/text/strip-nul";
import { keepAuditRecord, trackAuditWrite } from "./audit-backlog";
import type { SessionPayload } from "./session";

const logger = createLogger("audit");

type AuditInputValue = string | number | bigint | boolean | null | { [key: string]: AuditInputValue } | AuditInputValue[];

export type AuditRecord = {
  actorType: ActorType;
  actorId?: string;
  action: string;
  severity?: AuditSeverity;
  detail: Record<string, AuditInputValue>;
  /** Optional team stamp for multi-tenant isolation. */
  teamId?: string | null;
  /** When it happened, for a record that is written later. */
  createdAt?: Date;
};

/**
 * Write an audit log entry. Fire-and-forget by design — callers should catch
 * failures so audit writes do not block the main operation.
 */
export async function writeAuditLog(input: AuditRecord, db: Prisma.TransactionClient = prisma): Promise<void> {
  await db.auditLog.create({
    data: {
      actorType: input.actorType,
      actorId: input.actorId,
      action: input.action,
      severity: input.severity ?? "INFO",
      // Details carry user-typed text (a failed login's account name): jsonb cannot hold U+0000.
      detail: stripNulDeep(toJsonDto<unknown>(input.detail)) as Prisma.InputJsonObject,
      ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    },
  });
}

export function accountSecurityAuditTeam(session: Pick<SessionPayload, "roles" | "currentTeamId">) {
  return session.roles?.includes("admin") ? null : session.currentTeamId;
}

/**
 * Persist one record before the caller completes. A failed write never fails the operation: it is logged, and the
 * record is written as soon as the database takes it (audit-backlog.ts).
 */
async function persistAuditLog(input: AuditRecord): Promise<void> {
  const createdAt = new Date();
  await trackAuditWrite(writeAuditLog(input).catch((err: unknown) => {
    logger.error("audit write failed", err, { action: input.action, ...(input.actorId ? { actorId: input.actorId } : {}) });
    keepAuditRecord({ ...input, createdAt }, writeAuditLog);
  }));
}

/** Convenience: persist a USER audit record before the caller completes. */
export async function auditUserAction(
  actorId: string,
  action: string,
  detail: Record<string, AuditInputValue>,
  severity: AuditSeverity = "INFO",
  teamId?: string | null,
): Promise<void> {
  await persistAuditLog({ actorType: "USER", actorId, action, severity, detail, teamId });
}

/**
 * Convenience: persist a record of something the assistant did without a person confirming that action.
 * `actorId` is the account whose conversation authorised it, so the entry stays attributable to a person while
 * the source filter separates it from what that person did by hand.
 */
export async function auditAssistantAction(
  actorId: string,
  action: string,
  detail: Record<string, AuditInputValue>,
  severity: AuditSeverity = "INFO",
  teamId?: string | null,
): Promise<void> {
  await persistAuditLog({ actorType: "ASSISTANT", actorId, action, severity, detail, teamId });
}

/** Convenience: persist a SYSTEM audit record before the caller completes. */
export async function auditSystemAction(
  action: string,
  detail: Record<string, AuditInputValue>,
  severity: AuditSeverity = "INFO",
  teamId?: string | null,
): Promise<void> {
  await persistAuditLog({ actorType: "SYSTEM", action, severity, detail, teamId });
}
