import type { ExportMode } from "./export-types";

/** Keep nullable database dates distinct from the required manifest timestamps. */
export function dateToISO(date: Date): string;
export function dateToISO(date: Date | null | undefined): string | null;
export function dateToISO(date: Date | null | undefined) {
  return date?.toISOString() ?? null;
}

/** Quotas can exceed the integer precision of a JSON number. */
export function stringifyExportJson(value: unknown, indent?: number) {
  return JSON.stringify(value, (_key, field: unknown) => typeof field === "bigint" ? field.toString() : field, indent);
}

/** The standard export uses each field's wire placeholder (null, empty text or empty JSON). */
export function exportSecret<T, Placeholder>(mode: ExportMode, value: T, placeholder: Placeholder) {
  return mode === "full" ? value : placeholder;
}

/** Check both slash conventions before an archive reader can interpret "..". */
export function archiveMemberPath(name: string) {
  const path = name.replace(/\\/g, "/");
  return { path, hasTraversal: path.split("/").includes("..") };
}
