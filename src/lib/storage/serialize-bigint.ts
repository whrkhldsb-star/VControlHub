/** Match the JSON contract without depending on a process-wide BigInt.prototype patch. */
export function serializeBigInt(value: bigint | number | string): number | string;
export function serializeBigInt(value: bigint | number | string | null): number | string | null;
export function serializeBigInt(value: bigint | number | string | null) {
  if (typeof value !== "bigint") return value;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : value.toString();
}

export function serializeEntrySize<T extends { size: bigint | null }>({ size, ...entry }: T) {
  return { ...entry, size: serializeBigInt(size) };
}
