import { serializeBigInt } from "@/lib/format/bigint-json";

export { serializeBigInt };

export function serializeEntrySize<T extends { size: bigint | null }>({ size, ...entry }: T) {
  return { ...entry, size: serializeBigInt(size) };
}
