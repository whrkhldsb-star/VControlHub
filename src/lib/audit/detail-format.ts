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
import type { TFn } from "@/lib/i18n/core";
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
export function auditFieldLabel(field: string, t: TFn): string {
	const key = `audit.detailKey.${field}`;
	const label = t(key);
	return label === key ? field : label;
}

type CredentialChange = { credential: "replaced" | "cleared" };
type SettingChange = { before: unknown; after: unknown };

const isCredentialChange = (change: unknown): change is CredentialChange =>
	isRecord(change) && (change.credential === "replaced" || change.credential === "cleared");
const isSettingChange = (change: unknown): change is SettingChange =>
	isRecord(change) && "before" in change && "after" in change;

function describeValue(field: string, value: unknown, t: TFn): string {
	if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
		return t("audit.change.empty");
	}
	if (typeof value === "boolean") return t(value ? "audit.change.on" : "audit.change.off");
	if (Array.isArray(value)) return value.map(formatAuditDetailValue).join(t("common.listSeparator"));
	if (typeof value === "string" || typeof value === "number") {
		const key = `audit.change.value.${field}.${String(value).replaceAll("-", "_")}`;
		const label = t(key);
		return label === key ? String(value) : label;
	}
	return formatAuditDetailValue(value);
}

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
const TELLING = ["serverName", "targetUsername", "username", "name", "title", "entryName", "filename", "folderName", "templateName", "oldPath", "newPath",
	"path", "relativePath", "command", "summary", "message", "reason", "error", "failedError", "status"];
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
	const parts = Object.entries(detail).flatMap(([field, value]): Array<{ rank: number; text: string }> => {
		if (field === "changes" || (field === "fields" && Array.isArray(value))) return [{ rank: TELLING.length, text: describeAuditDetailValue(reader, field, value) }];
		const label = auditFieldLabel(field, t);
		const unset = value === null || value === undefined || value === "" || value === false || (Array.isArray(value) && value.length === 0);
		if (label === field || INTERNAL.test(field) || unset || (typeof value === "object" && !Array.isArray(value))) return [];
		const words = /size$/iu.test(field) && typeof value === "number" ? formatBytes(value) : describeValue(field, value, t);
		const rank = TELLING.indexOf(field);
		return [{ rank: rank === -1 ? TELLING.length : rank, text: t("audit.change.credential", { field: label, state: words }) }];
	});
	return parts.sort((a, b) => a.rank - b.rank).map((part) => part.text).join(t("common.listSeparator"));
}

/** One detail value as a viewer reads it: a change list in words, anything else as stored. */
export function describeAuditDetailValue({ action, t }: AuditDetailReader, key: string, value: unknown): string {
	if (key === "changes") {
		const lines = describeAuditChanges(value, t);
		if (lines) return lines.length ? lines.join(t("common.sentenceSeparator")) : t("audit.change.none");
	}
	// Profile saves used to record every field the form sent, changed or not.
	if (key === "fields" && action === "server.update" && Array.isArray(value)) {
		const fields = value.map((field) => auditFieldLabel(String(field), t)).join(t("common.listSeparator"));
		return t("audit.change.submittedOnly", { fields });
	}
	if ((key === "operation" || key === "refusal") && typeof value === "string") return describeValue(key, value, t);
	return formatAuditDetailValue(value);
}
