import { exportInteger } from "@/lib/system/export-serialization";

type StoredSize = string | number | bigint | null;

/** A recovered create job reports the same local artifact as a live worker. */
export function platformBackupJobResult(record: { id: string; status: string; filePath: string; fileSize: StoredSize }) {
  return backupRecordDto({ backupId: record.id, status: record.status, filePath: record.filePath, fileSize: record.fileSize ?? null });
}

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
