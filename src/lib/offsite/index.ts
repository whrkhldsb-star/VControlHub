/** The offsite store of backups: an S3-compatible bucket, its settings checked for use, and the identity of what was stored there. */
export { isUploadedObject, offsiteDestination, readUploadedObject, receiptVersionId } from "./destination";
export { runOffsiteDryRun, type OffsiteDryRunResult } from "./dry-run";
export { assertDeletableObjectKey, normalizeEndpoint, S3Client, S3Error, type S3ClientConfig, type S3Object } from "./s3-client";
export { offsiteConfigUpdateApiSchema, validateOffsiteConfigForUse } from "./schema";
