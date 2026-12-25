import type { OffsiteConfig } from "@/lib/settings/offsite-schema";
import type { S3Client } from "./s3-client";

/** Non-secret S3 namespace at upload. The key already contains its prefix. */
export function offsiteDestination(config: Pick<OffsiteConfig, "provider" | "endpoint" | "region" | "bucket">) {
  return JSON.stringify([config.provider, config.endpoint.replace(/\/+$/, ""), config.region, config.bucket]);
}

/**
 * The object version a stored receipt names. A bucket with versioning suspended answers
 * `x-amz-version-id: null` for an object that has no version of its own: it is recorded as
 * unversioned, so retention and deletion address the key, never a version literally called "null".
 * Apply it where a version id comes from the store; a stored receipt already holds a real id or none.
 */
export function receiptVersionId(versionId: string | null | undefined): string | null {
  return versionId && versionId !== "null" ? versionId : null;
}

/**
 * What the store reports for the object an upload just wrote. Null when a version id already names it, and
 * when the object cannot be read back or is no longer that upload: the receipt then has no identity to record.
 */
export async function readUploadedObject(client: Pick<S3Client, "headObject">, key: string, uploaded: { etag: string; versionId?: string }) {
  if (receiptVersionId(uploaded.versionId) || !uploaded.etag) return null;
  try {
    const object = await client.headObject(key);
    const modifiedAt = new Date(object?.lastModified ?? "");
    return object?.etag === uploaded.etag && !Number.isNaN(modifiedAt.getTime()) ? { etag: object.etag, modifiedAt } : null;
  } catch {
    return null;
  }
}

/**
 * Whether an unversioned object is still the one an upload left. The store's own report of that upload
 * identifies it. A receipt without one can only say the object is not newer than the upload, which holds
 * while this host's clock is not behind the store's.
 */
export function isUploadedObject(
  receipt: { uploadedAt: Date | null; etag?: string | null; modifiedAt?: Date | null },
  object: { etag: string; lastModified: string },
) {
  const modified = Date.parse(object.lastModified);
  // A listing may carry milliseconds where the read-back answered whole seconds.
  if (receipt.modifiedAt) return receipt.etag === object.etag && Math.floor(modified / 1000) === Math.floor(receipt.modifiedAt.getTime() / 1000);
  return receipt.uploadedAt != null && modified <= receipt.uploadedAt.getTime();
}
