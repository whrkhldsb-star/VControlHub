import { t } from "@/lib/i18n/service-translations";
import { settingLabel } from "@/lib/settings/setting-label";
import type { ExportFile, ImportIssue } from "./config-schema";

/**
 * What an import would run into, for the page. The preview names a row by its id and a problem by the key of its
 * text: nobody knows a row by its id, and the browser does not hold the services' texts, so both are worded here.
 */
export function describeImportIssues(issues: readonly ImportIssue[], tables: ExportFile["tables"]): ImportIssue[] {
  return issues.map((issue) => {
    const name = rowName(issue, tables);
    const text = issue.text ?? (issue.reason.startsWith("backend.") ? t(issue.reason) : undefined);
    return { ...issue, ...(name ? { name } : {}), ...(text ? { text } : {}) };
  });
}

function rowName({ table, id }: ImportIssue, tables: ExportFile["tables"]): string | undefined {
  if (table === "settings") return settingLabel(id, t);
  const rows: ReadonlyArray<Record<string, unknown>> = table === "storageAccess" ? [] : tables[table];
  const row = rows.find((candidate) => candidate.id === id);
  return [row?.name, row?.title, row?.displayName, row?.username].find((value): value is string => typeof value === "string" && value !== "");
}
