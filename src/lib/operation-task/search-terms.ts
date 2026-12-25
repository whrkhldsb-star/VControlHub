import { getBackupTypeLabel, getJobTypeLabel } from "@/lib/i18n/domain-labels";
import type { TFn } from "@/lib/i18n/core";
import { storedTitlePrefixes } from "@/lib/i18n/request-title";
import { NAMED_JOB_TYPES, serviceTranslations } from "@/lib/i18n/service-translations";
import type { OperationTaskSource } from "./dto";

const BACKUP_TYPES = ["DATABASE", "FILES", "FULL"];

/**
 * The stored values a searched word stands for. A task's source, a job's type, a backup's kind and the label before a
 * request's name are stored in English and shown in the reader's language: whoever types what is on the page has to
 * find the row it stands in.
 */
export function searchTerms(word: string, t: TFn) {
  const needle = word.toLowerCase();
  const finds = (label: string) => label.toLowerCase().includes(needle);
  // "Syncing {node}" is on the page as "Syncing nas01": the words around a name lead to the sentence too.
  const findsAround = (sentence: string) => sentence.toLowerCase().split(/\{[^}]*\}/).map((part) => part.trim())
    .some((part) => part.length >= (/[\u3400-\u9fff]/.test(part) ? 2 : 4) && needle.includes(part));
  return {
    /** The word names the source itself: every one of its tasks is found. */
    names: (source: OperationTaskSource | "scheduled") => source.includes(needle) || finds(t(`backend.operationTask.source.${source}`)),
    // Include the code when the search names the displayed sentence. The projection checks the rendered value.
    messageCodes: Object.keys(serviceTranslations.en).filter(key =>
      /^(backend\.(stored|downloads|job|execution|scheduled-task|backup)\.|apiDownloads\.)/.test(key) && (finds(t(key)) || findsAround(t(key)))),
    jobTypes: NAMED_JOB_TYPES.filter((type) => finds(getJobTypeLabel(t, type))),
    backupTypes: BACKUP_TYPES.filter((type) => finds(getBackupTypeLabel(t, type))),
    titlePrefixes: storedTitlePrefixes(t, finds),
  };
}
