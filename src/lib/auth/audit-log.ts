import type { ActorType, AuditSeverity, Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { toJsonDto } from "@/lib/format/bigint-json";
import { createLogger } from "@/lib/logging";
import { stripNulDeep } from "@/lib/text/strip-nul";
import type { SessionPayload } from "./session";

const logger = createLogger("audit");

type AuditInputValue = string | number | bigint | boolean | null | { [key: string]: AuditInputValue } | AuditInputValue[];

type WriteAuditLogInput = {
	actorType: ActorType;
	actorId?: string;
	action: string;
	severity?: AuditSeverity;
	detail: Record<string, AuditInputValue>;
	/** Optional team stamp for multi-tenant isolation. */
	teamId?: string | null;
};

/**
 * Write an audit log entry. Fire-and-forget by design — callers should catch
 * failures so audit writes do not block the main operation.
 */
export async function writeAuditLog(input: WriteAuditLogInput, db: Prisma.TransactionClient = prisma): Promise<void> {
	await db.auditLog.create({
		data: {
			actorType: input.actorType,
			actorId: input.actorId,
			action: input.action,
			severity: input.severity ?? "INFO",
			// Details carry user-typed text (a failed login's account name): jsonb cannot hold U+0000.
			detail: stripNulDeep(toJsonDto<unknown>(input.detail)) as Prisma.InputJsonObject,
			...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
		},
	});
}

export function accountSecurityAuditTeam(session: Pick<SessionPayload, "roles" | "currentTeamId">) {
	return session.roles?.includes("admin") ? null : session.currentTeamId;
}

/** Convenience: persist a USER audit record before the caller completes. */
export async function auditUserAction(
	actorId: string,
	action: string,
	detail: Record<string, AuditInputValue>,
	severity: AuditSeverity = "INFO",
	teamId?: string | null,
): Promise<void> {
	try {
		await writeAuditLog({ actorType: "USER", actorId, action, severity, detail, teamId });
	} catch (err) {
		logger.error("audit write failed", err, { action, actorId });
	}
}

/** Convenience: persist a SYSTEM audit record before the caller completes. */
export async function auditSystemAction(
	action: string,
	detail: Record<string, AuditInputValue>,
	severity: AuditSeverity = "INFO",
	teamId?: string | null,
): Promise<void> {
	try {
		await writeAuditLog({ actorType: "SYSTEM", action, severity, detail, teamId });
	} catch (err) {
		logger.error("audit write failed", err, { action });
	}
}
