import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { inspectArchive } from "../../../scripts/lib/backup-archive.mjs";
import { applicationSchema } from "../../../scripts/lib/backup-common.mjs";
import type { RestoreComponent } from "./service-commands";
import type { BackupType } from "./service-types";

/** Show just the selected overlay, without extracting the payload or returning any archived settings. */
export async function restoreImpact(type: BackupType, component: RestoreComponent, archive: string, signal?: AbortSignal) {
  const schema: string | null = component === "files" ? null : applicationSchema(process.env);
  if (type === "DATABASE") return { schema, files: null };
  const plan = await inspectArchive(archive, signal).catch(() => {
    signal?.throwIfAborted();
    throw new BusinessError(t("backend.backup.restoreArchiveInvalid"));
  });
  if (schema && !plan.databaseMember) throw new BusinessError(t("backend.backup.restoreDatabaseMissing"));
  if (schema && plan.sourceSchema !== undefined && plan.sourceSchema !== schema) {
    throw new BusinessError(t("backend.backup.restoreSchemaMismatch"));
  }
  return {
    schema,
    files: component === "database" ? null : { ...plan.overlay, externalRoots: plan.externalRoots.length as number },
  };
}
