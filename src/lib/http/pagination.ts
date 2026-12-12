import { serializeBigInt, type JsonInteger } from "@/lib/format/bigint-json";

export type PageInfo = {
  page: number;
  pageSize: number;
  totalItems: JsonInteger;
  totalPages: JsonInteger;
};

/** A one-item last page must survive division even above the safe integer range. */
export function pageCount(totalItems: JsonInteger, pageSize: number): JsonInteger {
  if (typeof totalItems === "number") return Math.max(1, Math.ceil(totalItems / pageSize));
  const total = BigInt(totalItems);
  if (total <= 0) return 1;
  return serializeBigInt((total - BigInt(1)) / BigInt(pageSize) + BigInt(1));
}
