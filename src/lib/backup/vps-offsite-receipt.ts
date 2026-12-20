import type { VpsBackupRecord } from "@prisma/client";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isUploadedObject, offsiteDestination, receiptVersionId } from "@/lib/storage/offsite/destination";
import type { S3Object } from "@/lib/storage/offsite/s3-client";

export type VpsOffsiteReceipt = Pick<VpsBackupRecord,
  "offsiteDestination" | "offsiteVersionId" | "offsiteSize" | "offsiteUploadedAt" | "offsiteEtag" | "offsiteModifiedAt">;

/** Read and delete only in the namespace the backup was uploaded to. */
export async function openVpsOffsiteReceipt(record: VpsOffsiteReceipt) {
  const [{ loadOffsiteConfig }, { validateOffsiteConfigForUse }] = await Promise.all([
    import("@/lib/settings/offsite"), import("@/lib/storage/offsite/schema"),
  ]);
  const config = await loadOffsiteConfig();
  if (!config.enabled || validateOffsiteConfigForUse(config).length || record.offsiteDestination !== offsiteDestination(config)) return null;
  const { S3Client } = await import("@/lib/storage/offsite/s3-client");
  return { client: new S3Client(config), versionId: receiptVersionId(record.offsiteVersionId) };
}

/** A new version at a formerly unversioned key is a replacement, even if its size and timestamp match. */
export function matchesUnversionedReceipt(
  record: VpsOffsiteReceipt & { checksumSha256?: string | null },
  object: Omit<S3Object, "key"> & { versionId: string | null; checksumSha256: string | null },
) {
  if (receiptVersionId(object.versionId) || !object.etag || String(object.size) !== record.offsiteSize) return false;
  if (!isUploadedObject({ uploadedAt: record.offsiteUploadedAt, etag: record.offsiteEtag, modifiedAt: record.offsiteModifiedAt }, object)) return false;
  return !record.checksumSha256 || object.checksumSha256 == null || object.checksumSha256 === record.checksumSha256.toLowerCase();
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
  if (!matchesUnversionedReceipt(record, object)) {
    throw new ConflictError(t("vpsBackupApi.errorOffsiteDestination"));
  }
  return client.deleteObject(key, null, object.etag);
}
