import { serializeBigInt } from "@/lib/format/bigint-json";
import type { ExportMode } from "./export-types";

export { stringifyWithBigInt as stringifyExportJson } from "@/lib/format/bigint-json";

/** Keep nullable database dates distinct from the required manifest timestamps. */
export function dateToISO(date: Date): string;
export function dateToISO(date: Date | null | undefined): string | null;
export function dateToISO(date: Date | null | undefined) {
  return date?.toISOString() ?? null;
}

/** Missing nullable columns are exported as explicit nulls. */
export function exportInteger(value: bigint): number | string;
export function exportInteger(value: bigint | null | undefined): number | string | null;
export function exportInteger(value: bigint | null | undefined) {
  return serializeBigInt(value ?? null);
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
