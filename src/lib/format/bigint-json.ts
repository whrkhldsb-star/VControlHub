import { isRecord } from "@/lib/type-guards";

/** Keep existing numeric clients working and carry larger integers as exact decimal text. */
export type JsonInteger = number | string;

export function serializeBigInt(value: bigint | JsonInteger): JsonInteger;
export function serializeBigInt(value: bigint | JsonInteger | null): JsonInteger | null;
export function serializeBigInt(value: bigint | JsonInteger | null) {
  if (typeof value !== "bigint") return value;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : value.toString();
}

/** Use at text boundaries, including nested fields and values returned by toJSON. */
export function stringifyWithBigInt(value: unknown, indent?: number) {
  return JSON.stringify(value, (_key, field: unknown) => typeof field === "bigint" ? serializeBigInt(field) : field, indent);
}

type JsonDto<T> = T extends bigint ? JsonInteger
  : T extends Date ? string
  : T extends { toJSON(): unknown } ? T
  : T extends object ? { [K in keyof T]: JsonDto<T[K]> }
  : T;

/** For plain data passed to JSON columns or response APIs that take an object. */
export function toJsonDto<T>(value: T): JsonDto<T>;
export function toJsonDto(value: unknown): unknown {
  if (typeof value === "bigint") return serializeBigInt(value);
  if (value instanceof Date) return value.toJSON();
  if (Array.isArray(value)) return value.map(toJsonDto);
  if (isRecord(value) && typeof value.toJSON !== "function") {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, toJsonDto(field)]));
  }
  return value;
}
