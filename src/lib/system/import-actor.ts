/**
 * The administrator who runs a configuration import, proved again inside the
 * import's own transaction.
 *
 * The route checks the session once, before a large body is parsed and before
 * the import may wait on locks and retry. An administrator demoted, disabled,
 * reset or signed out in that window must not still commit the global RBAC
 * catalog, users and settings, so every transaction attempt (each retry takes
 * a new snapshot) re-proves the actor before any row is written.
 */
import type { Prisma } from "@prisma/client";

import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import type { ExportFile, ImportOptions } from "./config-schema";
import { ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { assertCurrentUserManager } from "@/lib/user/row-lock";

export async function assertImportActor(tx: Prisma.TransactionClient, actor: SessionPayload | null | undefined): Promise<void> {
  // No verified administrator, no import: fail closed for any caller that
  // forgets to pass one.
  if (!actor) throw new ForbiddenError(t("backend.system.configImportRequiresPlatformAdmin"));
  // Locks the actor's user row and its `admin` role grant, then requires the
  // account to be active, free of a forced password change, and still bound
  // to the credentials, epoch and live sign-in that authorized the import.
  await assertCurrentUserManager(tx, actor);
}

/** Check both the incoming AI ceiling and any existing ceiling the import could replace. */
export async function assertImportOverrideAccess(session: SessionPayload, file: ExportFile, options: ImportOptions) {
  const overrides = options.importSettings ? file.tables.approvalPolicyOverrides ?? [] : [];
  if (!overrides.length || sessionHasPermission(session, "ai:ops:manage")) return;
  if (overrides.some(row => row.aiMaxAutomationMode !== null || row.aiFullAutoAllowCritical === false)) {
    throw new ForbiddenError(t("backend.approvalOverride.aiOpsManageRequiredUpdate"));
  }
  if (!options.overwriteExisting) return;
  const existing = await prisma.approvalPolicyOverride.findFirst({
    where: {
      OR: [{ id: { in: overrides.map(row => row.id) } }, { scopeKey: { in: overrides.map(row => row.scopeKey) } }],
      AND: [{ OR: [{ aiMaxAutomationMode: { not: null } }, { aiFullAutoAllowCritical: false }] }],
    },
    select: { id: true },
  });
  if (existing) throw new ForbiddenError(t("backend.approvalOverride.aiOpsManageRequiredUpdate"));
}
