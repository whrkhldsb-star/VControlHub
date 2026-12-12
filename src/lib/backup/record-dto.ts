import { exportInteger } from "@/lib/system/export-serialization";

type StoredSize = string | number | bigint | null;

/** Preserve existing text sizes and convert native integers before crossing a JSON boundary. */
export function backupRecordDto<T extends { fileSize: StoredSize; offsiteSize?: StoredSize }>(record: T) {
  const { fileSize, offsiteSize, ...rest } = record;
  return {
    ...rest,
    fileSize: typeof fileSize === "bigint" ? exportInteger(fileSize) : fileSize,
    ...(offsiteSize !== undefined && { offsiteSize: typeof offsiteSize === "bigint" ? exportInteger(offsiteSize) : offsiteSize }),
  };
}
