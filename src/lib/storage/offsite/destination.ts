import type { OffsiteConfig } from "@/lib/settings/offsite-schema";

/** Non-secret S3 namespace at upload. The key already contains its prefix. */
export function offsiteDestination(config: Pick<OffsiteConfig, "provider" | "endpoint" | "region" | "bucket">) {
  return JSON.stringify([config.provider, config.endpoint.replace(/\/+$/, ""), config.region, config.bucket]);
}

/**
 * The object version a stored receipt names. A bucket with versioning suspended answers
 * `x-amz-version-id: null` for an object that has no version of its own: it is recorded as
 * unversioned, so retention and deletion address the key, never a version literally called "null".
 */
export function receiptVersionId(versionId: string | null | undefined): string | null {
  return versionId && versionId !== "null" ? versionId : null;
}
