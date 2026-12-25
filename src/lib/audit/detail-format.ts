/**
 * Shared renderer for an audit log's `detail` JSON.
 *
 * `String(value)` collapses every nested object to "[object Object]", and audit
 * details routinely nest — `ai.ops.settings.update` records `{ mode: { from, to } }`,
 * other writers pass metric readings, playbook step lists or zod issues. Both the
 * audit table and the CSV export need the real values, so both come through here.
 */

import { stringifyWithBigInt } from "@/lib/format/bigint-json";
import { formatBytes } from "@/lib/format/bytes";
import { knownLabel, labelOr, type TFn } from "@/lib/i18n/core";
import { getBackupTypeLabel, getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { hiddenPageNames } from "@/lib/settings/navigation";
import { settingLabel } from "@/lib/settings/setting-label";
import { isRecord } from "@/lib/type-guards";

/** Who reads a record: the viewer's translator and the record's action. Without one, values read as stored. */
export type AuditDetailReader = { action: string; t: TFn };

/** One `key=value` fragment per detail field, nested values serialised as JSON. */
export function auditDetailEntries(
  detail: Record<string, unknown> | null | undefined,
  reader?: AuditDetailReader,
): string[] {
  if (!detail) return [];
  return Object.entries(detail).map(
    ([key, value]) => `${key}=${reader ? describeAuditDetailValue(reader, key, value) : formatAuditDetailValue(value)}`,
  );
}

/** Scalars as-is; objects and arrays as compact JSON. */
export function formatAuditDetailValue(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== "object") return String(value);
  try {
    return stringifyWithBigInt(value) ?? String(value);
  } catch {
    // A circular structure cannot come back from the database, but a caller may
    // hand one straight to the formatter.
    return String(value);
  }
}

/** The whole detail object on one line. */
export function formatAuditDetail(
  detail: Record<string, unknown> | null | undefined,
  separator = ", ",
  reader?: AuditDetailReader,
): string {
  return auditDetailEntries(detail, reader).join(separator);
}

/** A detail field's name as people read it ("IP address", not "ip"), or its key when it has none. */
export const auditFieldLabel = (field: string, t: TFn) =>
  field === "navigation.hiddenPages" ? settingLabel(field, t) : labelOr(t, `audit.detailKey.${field}`, field);

type CredentialChange = { credential: "replaced" | "cleared" };
type SettingChange = { before: unknown; after: unknown };

/** A command's title as every other page names it ("Restart service: …" is stored in English). */
const commandTitle = ({ action, t }: AuditDetailReader, field: string, value: unknown) =>
  (field === "title" && typeof value === "string" && action.startsWith("command.") ? localizeRequestTitle(value, t) : null);

const isCredentialChange = (change: unknown): change is CredentialChange =>
  isRecord(change) && (change.credential === "replaced" || change.credential === "cleared");
const isSettingChange = (change: unknown): change is SettingChange =>
  isRecord(change) && "before" in change && "after" in change;

function describeValue(field: string, value: unknown, t: TFn): string {
  if (field === "navigation.hiddenPages" && typeof value === "string") return hiddenPageNames(value, t);
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
    return t("audit.change.empty");
  }
  if (typeof value === "boolean") return t(value ? "audit.change.on" : "audit.change.off");
  if (Array.isArray(value)) return value.map(formatAuditDetailValue).join(t("common.listSeparator"));
  if (typeof value === "string" || typeof value === "number") {
    return knownLabel(t, `audit.change.value.${field}.${String(value).replaceAll("-", "_")}`)
      ?? ((typeof value === "string" && describeCode(field, value, t)) || String(value));
  }
  return formatAuditDetailValue(value);
}

/** A code the platform writes into a detail ("APPROVED", "database", "disk_usage", "high") by its label; null for any other value. */
function describeCode(field: string, value: string, t: TFn): string | null {
  if (field === "status") return getDomainStatusLabel(t, value) === value ? null : getDomainStatusLabel(t, value);
  if (field === "type") return getBackupTypeLabel(t, value) === value ? null : getBackupTypeLabel(t, value);
  if (field === "metric") return knownLabel(t, `alertRulesPage.metric.${value}`);
  if (field === "riskLevel") return knownLabel(t, `aiPage.risk.${value.toLowerCase()}`);
  if (field === "origin") return knownLabel(t, `requestsPage.origin.${value}`);
  return null;
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * How a command's run ended, from the numbers its record keeps: "2 of 3 servers succeeded". A record written before
 * it kept its code (`ending`) is told by its status and numbers; one that cannot be told (an executor error, whose
 * message only its old English sentence held) is null, and that sentence is shown instead.
 */
export function describeCommandOutcome(detail: Record<string, unknown>, t: TFn): string | null {
  const completed = count(detail.completedCount);
  const total = count(detail.totalCount);
  const ending = typeof detail.ending === "string" ? detail.ending
    : detail.status === "CANCELLED" ? "stoppedByOperator"
      : detail.phase === "executor_error" ? null
        : typeof detail.haltReason === "string" ? "halted" : "counts";
  if (ending === "stoppedByOperator") return t("audit.commandOutcome.stopped");
  if (ending === "empty") return t("audit.commandOutcome.empty");
  if (ending === "executorError") return typeof detail.error === "string" ? t("audit.commandOutcome.executorError", { error: detail.error }) : null;
  if (ending === null || completed === null || total === null) return null;
  if (ending === "halted") {
    const reason = String(detail.haltReason);
    return t("audit.commandOutcome.halted", { completed, total, skipped: count(detail.skippedCount) ?? 0, reason: knownLabel(t, `requestsPage.halt.${reason}`) ?? reason });
  }
  return t("audit.commandOutcome.counts", { completed, total });
}

/** What the outcome sentence of a command's run says already: not repeated after it. */
const OUTCOME_FIELDS = new Set(["ending", "summary", "status", "completedCount", "totalCount", "skippedCount", "haltReason", "error", "phase"]);

/**
 * A record's `changes` as sentences, credentials first: "Description: old → new", "RDP password: replaced". Null
 * when the value is no change list; it is then shown as stored.
 */
export function describeAuditChanges(value: unknown, t: TFn): string[] | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (!entries.every(([, change]) => isCredentialChange(change) || isSettingChange(change))) return null;
  const ordered = [...entries.filter(([, change]) => isCredentialChange(change)),
    ...entries.filter(([, change]) => !isCredentialChange(change))];
  return ordered.map(([field, change]) => isCredentialChange(change)
    ? t("audit.change.credential", {
      field: auditFieldLabel(field, t),
      state: t(change.credential === "cleared" ? "audit.change.cleared" : "audit.change.replaced"),
    })
    : t("audit.change.setting", {
      field: auditFieldLabel(field, t),
      before: describeValue(field, (change as SettingChange).before, t),
      after: describeValue(field, (change as SettingChange).after, t),
    }));
}

/** What tells one record from the next, most telling first; the other fields follow as recorded. */
const TELLING = ["serverNames", "command", "riskLevel", "serverName", "leftOutServer", "targetUsername", "username", "name", "title", "entryName", "filename", "folderName", "templateName", "oldPath", "newPath",
  "path", "relativePath", "summary", "message", "reason", "error", "failedError", "status"];
/** Ids, digests and lengths lead to a record or prove it; nobody tells records apart by them. */
const INTERNAL = /(?:^id|Ids?|Sha256|Fingerprint|Length|Prefix|Suffix)$/u;

/**
 * A record's detail as one line of a list: its named fields in words, the telling ones first. What only the whole
 * record explains (ids, digests, nested values, fields without a name, what is unset) is left to it. Empty when nothing is
 * left to say.
 */
export function summarizeAuditDetail(detail: Record<string, unknown> | null | undefined, reader: AuditDetailReader): string {
  if (!detail) return "";
  const { t } = reader;
  const outcome = reader.action.startsWith("command.execute.") ? describeCommandOutcome(detail, t) : null;
  const parts = Object.entries(detail).flatMap(([field, value]): Array<{ rank: number; text: string }> => {
    if (outcome && OUTCOME_FIELDS.has(field)) return [];
    if (field === "changes" || (field === "fields" && Array.isArray(value))) return [{ rank: TELLING.length, text: describeAuditDetailValue(reader, field, value) }];
    const label = auditFieldLabel(field, t);
    const unset = value === null || value === undefined || value === "" || value === false || (Array.isArray(value) && value.length === 0);
    if (label === field || INTERNAL.test(field) || unset || (typeof value === "object" && !Array.isArray(value))) return [];
    const words = commandTitle(reader, field, value) ?? (/size$/iu.test(field) && typeof value === "number" ? formatBytes(value) : describeValue(field, value, t));
    const rank = TELLING.indexOf(field);
    return [{ rank: rank === -1 ? TELLING.length : rank, text: t("audit.change.credential", { field: label, state: words }) }];
  });
  const line = parts.sort((a, b) => a.rank - b.rank).map((part) => part.text);
  return (outcome ? [outcome, ...line] : line).join(t("common.listSeparator"));
}

/** One detail value as a viewer reads it: a change list in words, anything else as stored. */
export function describeAuditDetailValue(reader: AuditDetailReader, key: string, value: unknown): string {
  const { action, t } = reader;
  const title = commandTitle(reader, key, value);
  if (title !== null) return title;
  if (key === "changes") {
    const lines = describeAuditChanges(value, t);
    if (lines) return lines.length ? lines.join(t("common.sentenceSeparator")) : t("audit.change.none");
  }
  if (action === "settings.update" && key === "keys" && Array.isArray(value)) {
    return value.map((field) => auditFieldLabel(String(field), t)).join(t("common.listSeparator"));
  }
  // Profile saves used to record every field the form sent, changed or not.
  if (key === "fields" && action === "server.update" && Array.isArray(value)) {
    const fields = value.map((field) => auditFieldLabel(String(field), t)).join(t("common.listSeparator"));
    return t("audit.change.submittedOnly", { fields });
  }
  if ((key === "operation" || key === "refusal" || key === "ending") && typeof value === "string") return describeValue(key, value, t);
  if (typeof value === "string") return describeCode(key, value, t) ?? value;
  return formatAuditDetailValue(value);
}
