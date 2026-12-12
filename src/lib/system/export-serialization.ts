import type { ExportMode } from "./export-types";

/** Keep nullable database dates distinct from the required manifest timestamps. */
export function dateToISO(date: Date): string;
export function dateToISO(date: Date | null | undefined): string | null;
export function dateToISO(date: Date | null | undefined) {
  return date?.toISOString() ?? null;
}

/** Match the JSON wire format even in workers without the global BigInt patch. */
export function exportInteger(value: bigint): number | string;
export function exportInteger(value: bigint | null | undefined): number | string | null;
export function exportInteger(value: bigint | null | undefined) {
  if (value == null) return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : value.toString();
}

export function stringifyExportJson(value: unknown, indent?: number) {
  return JSON.stringify(value, (_key, field: unknown) => typeof field === "bigint" ? exportInteger(field) : field, indent);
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
