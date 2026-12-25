import { offsiteEndpointProblem } from "./offsite-endpoint";

/**
 * What is wrong with the offsite endpoint, bucket or path prefix, by the rules the save and the S3 client apply:
 * one function for the settings form (before it asks to confirm) and for the server. Browser-safe. A problem is an
 * i18n key under `settingsClient.validate.offsite.` (dictionary `offsite-settings`), said under its field.
 */
export type OffsiteFieldProblem = {
  field: "offsite.endpoint" | "offsite.bucket" | "offsite.pathPrefix";
  reason: string;
};

const BUCKET_NAME = /^(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i;
const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;

/** A bucket name S3 accepts: 3–63 letters, digits, dots or hyphens, a letter or digit at each end, not an IPv4 address. */
export function isValidOffsiteBucketName(name: string): boolean {
  return BUCKET_NAME.test(name) && !IPV4_LITERAL.test(name);
}

export function offsiteEndpointFieldProblem(value: string): string | null {
  if (!value.trim()) return null;
  const problem = offsiteEndpointProblem(value);
  return problem ? `settingsClient.validate.offsite.endpoint.${problem}` : null;
}

export function offsiteBucketFieldProblem(value: string): string | null {
  const name = value.trim();
  return name && !isValidOffsiteBucketName(name) ? "settingsClient.validate.offsite.bucket.invalid" : null;
}

/** The server adds the trailing slash itself; "/" alone would make retention clean the whole bucket. */
export function offsitePathPrefixFieldProblem(value: string, enabled: boolean): string | null {
  const prefix = value.trim();
  return enabled && (!prefix || prefix === "/") ? "settingsClient.validate.offsite.pathPrefix.required" : null;
}

export function offsiteFieldProblem(values: { enabled: boolean; endpoint: string; bucket: string; pathPrefix: string }): OffsiteFieldProblem | null {
  const checks: Array<[OffsiteFieldProblem["field"], string | null]> = [
    ["offsite.endpoint", offsiteEndpointFieldProblem(values.endpoint)],
    ["offsite.bucket", offsiteBucketFieldProblem(values.bucket)],
    ["offsite.pathPrefix", offsitePathPrefixFieldProblem(values.pathPrefix, values.enabled)],
  ];
  const found = checks.find(([, reason]) => reason !== null);
  return found ? { field: found[0], reason: found[1]! } : null;
}
