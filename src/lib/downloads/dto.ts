import { isRecord } from "@/lib/type-guards";

type DownloadDto<T> = T extends bigint ? number | string
  : T extends Date ? string
  : T extends object ? { [K in keyof T]: DownloadDto<T[K]> }
  : T;

/** Serialize download responses and persisted relay JSON even in workers without BigInt.toJSON. */
export function downloadDto<T>(value: T): DownloadDto<T>;
export function downloadDto(value: unknown): unknown {
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value.toString();
  }
  if (value instanceof Date) return value.toJSON();
  if (Array.isArray(value)) return value.map(downloadDto);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, downloadDto(field)]));
  }
  return value;
}

/** DownloadTask counters are decimal text, including when the total exceeds the safe integer range. */
export function completedDownloadBytes(files: ReadonlyArray<{ size: number | bigint }>) {
  const total = files.reduce((sum, file) => sum + BigInt(file.size), BigInt(0)).toString();
  return { completedBytes: total, totalBytes: total, fileSize: total };
}

/** Keep aria2's decimal strings exact instead of rounding them through Number on every poll. */
export function storedByteCount(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value === "bigint") return value >= BigInt(0) ? value.toString() : null;
  if (typeof value === "string" && /^\d+$/.test(value)) return value.replace(/^0+(?=\d)/, "");
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? String(Math.trunc(numeric)) : null;
}
