import type { VpsBackupRecord } from "@prisma/client";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isUploadedObject, offsiteDestination, receiptVersionId, type S3Object } from "@/lib/offsite";

export type VpsOffsiteReceipt = Pick<VpsBackupRecord,
  "offsiteDestination" | "offsiteVersionId" | "offsiteSize" | "offsiteUploadedAt" | "offsiteEtag" | "offsiteModifiedAt">;

/** Read and delete only in the namespace the backup was uploaded to. */
export async function openVpsOffsiteReceipt(record: VpsOffsiteReceipt) {
  const [{ loadOffsiteConfig }, { validateOffsiteConfigForUse }] = await Promise.all([
    import("@/lib/settings/offsite"), import("@/lib/offsite"),
  ]);
  const config = await loadOffsiteConfig();
  if (!config.enabled || validateOffsiteConfigForUse(config).length || record.offsiteDestination !== offsiteDestination(config)) return null;
  const { S3Client } = await import("@/lib/offsite");
  return { client: new S3Client(config), versionId: record.offsiteVersionId };
}

/** Check the response itself for both the recovery-point HEAD and the download GET. */
export function matchesVpsOffsiteReceipt(
  record: VpsOffsiteReceipt & Partial<Pick<VpsBackupRecord, "fileSize" | "checksumSha256">>,
  object: Omit<S3Object, "key"> & { versionId: string | null; checksumSha256: string | null },
) {
  const size = String(object.size);
  if (record.fileSize != null && size !== record.fileSize) return false;
  if (record.checksumSha256 && object.checksumSha256 != null && object.checksumSha256.toLowerCase() !== record.checksumSha256.toLowerCase()) return false;
  if (record.offsiteVersionId) {
    // A legacy versioned receipt can still be checked against the original archive's size.
    return object.versionId === record.offsiteVersionId && size === (record.offsiteSize ?? record.fileSize);
  }
  // A new version at a formerly unversioned key is a replacement, even when size and timestamp match.
  if (receiptVersionId(object.versionId) || !object.etag || size !== record.offsiteSize) return false;
  return isUploadedObject({ uploadedAt: record.offsiteUploadedAt, etag: record.offsiteEtag, modifiedAt: record.offsiteModifiedAt }, object);
}

export async function deleteVpsOffsiteCopy(key: string, record: VpsOffsiteReceipt) {
  const receipt = await openVpsOffsiteReceipt(record);
  if (!receipt) throw new ConflictError(t("vpsBackupApi.errorOffsiteDestination"));
  const { client, versionId } = receipt;
  if (versionId) return client.deleteObject(key, versionId);

  // An unversioned record has no immutable version to address.
  // Reject a replacement and bind DELETE to the object we just checked.
  const object = await client.headObject(key);
  if (!object) return;
  if (!matchesVpsOffsiteReceipt(record, object)) {
    throw new ConflictError(t("vpsBackupApi.errorOffsiteDestination"));
  }
  return client.deleteObject(key, null, object.etag);
}
