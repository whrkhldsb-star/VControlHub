import { z } from "zod";
import { isSettingsEmail } from "@/lib/settings/field-predicates";
import { isValidOffsiteBucketName } from "@/lib/settings/offsite-fields";
import { OffsiteConfigSchema, type OffsiteConfig } from "@/lib/settings/offsite-schema";
import { normalizeEndpoint } from "./s3-client";

export const offsiteConfigUpdateApiSchema = z
  .object({
    enabled: z.boolean().optional(),
    provider: OffsiteConfigSchema.shape.provider.optional(),
    endpoint: z.string().max(2048).optional(),
    region: z.string().max(128).optional(),
    bucket: z.string().max(128).optional(),
    accessKeyId: z.string().max(256).optional(),
    secretAccessKey: z.string().max(512).optional(),
    pathPrefix: z.string().max(256).optional(),
    dailyWindowHour: OffsiteConfigSchema.shape.dailyWindowHour.optional(),
    retentionDays: OffsiteConfigSchema.shape.retentionDays.optional(),
    failureAlertRecipient: z.string().max(256).optional(),
  })
  .strict();

/** Returns a list of human-readable issues, empty list = ok. */
export function validateOffsiteConfigForUse(config: OffsiteConfig): string[] {
  const issues: string[] = [];
  if (!config.enabled) return issues; // not an issue, caller can short-circuit
  if (!config.endpoint.trim()) {
    issues.push("Endpoint not configured");
  } else {
    try {
      normalizeEndpoint(config.endpoint);
    } catch {
      issues.push("Endpoint is invalid or points to a blocked address");
    }
  }
  if (!config.region.trim()) issues.push("Region not configured");
  if (!config.bucket.trim()) {
    issues.push("Bucket not configured");
  } else if (!isValidOffsiteBucketName(config.bucket.trim())) {
    issues.push("Bucket name is invalid");
  }
  if (!config.accessKeyId.trim()) issues.push("AccessKeyId not configured");
  if (!config.secretAccessKey.trim()) issues.push("SecretAccessKey not configured");
  // Reject root/empty prefix when offsite is enabled — pathPrefix="/" lists the whole bucket.
  if (!config.pathPrefix.trim() || config.pathPrefix === "/") {
    issues.push("pathPrefix must be a non-root key prefix (e.g. vcontrolhub-backups/)");
  }
  if (config.dailyWindowHour < 0 || config.dailyWindowHour > 23) {
    issues.push("dailyWindowHour must be between 0 and 23");
  }
  if (config.retentionDays < 1) {
    issues.push("retentionDays must be >= 1");
  }
  if (
    config.failureAlertRecipient.trim() &&
    !isSettingsEmail(config.failureAlertRecipient.trim())
  ) {
    issues.push("failureAlertRecipient is not a valid email address");
  }
  return issues;
}
