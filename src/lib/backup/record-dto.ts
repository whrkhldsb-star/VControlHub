import { exportInteger } from "@/lib/system/export-serialization";

type StoredSize = string | number | bigint | null;

/** Preserve existing text sizes and convert native integers before crossing a JSON boundary. */
export function backupRecordDto<T extends { fileSize: StoredSize; offsiteSize?: StoredSize; jobId?: string | null; typeV2?: string | null }>(record: T) {
  const { fileSize, offsiteSize, jobId: _jobId, typeV2, ...rest } = record;
  return {
    ...rest,
    ...(typeV2 != null && { type: typeV2 }),
    fileSize: typeof fileSize === "bigint" ? exportInteger(fileSize) : fileSize,
    ...(offsiteSize !== undefined && { offsiteSize: typeof offsiteSize === "bigint" ? exportInteger(offsiteSize) : offsiteSize }),
  };
}
