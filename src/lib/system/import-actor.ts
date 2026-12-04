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

import type { SessionPayload } from "@/lib/auth/session";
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
