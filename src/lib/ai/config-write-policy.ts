import { classifyConfigWritePath, isProtectedConfigAction } from "@/lib/command";

export {
  classifyConfigWritePath,
  isProtectedConfigAction,
  MAX_CONFIG_PATH_LENGTH,
  type ConfigPathClassification,
  type ConfigRefusalReason,
} from "@/lib/command";

/**
 * True whenever a config write/rollback lacks a verified compare-and-swap baseline,
 * touches a protected credential-shaped path, or changes a line that holds a secret —
 * forcing manual confirmation and blocking unattended AUTO / FULL_AUTO blind writes.
 */
export function requiresConfigExplicitAck(actionType: string, params: Record<string, unknown>): boolean {
  if (isProtectedConfigAction(actionType, params)) return true;
  if (actionType !== "modify_config") return false;
  const expected = normalizeExpectedBefore(params.expectedBeforeSha256);
  const preview = params.configPreview && typeof params.configPreview === "object" && !Array.isArray(params.configPreview)
    ? (params.configPreview as Record<string, unknown>)
    : null;
  const status = preview ? preview.status : null;
  // A change that touches a line holding a secret is never run unattended: the masked diff cannot show what the
  // secret becomes, so a person has to say they mean it.
  const secret = preview?.secretChange && typeof preview.secretChange === "object"
    ? (preview.secretChange as Record<string, unknown>)
    : null;
  const touchesSecret = Boolean(secret && (Number(secret.modified) > 0 || Number(secret.added) > 0));
  return expected === "*" || status === "unavailable" || touchesSecret;
}

/** True when a path may be written at all (either tier). */
export function isConfigPathWritable(raw: unknown): boolean {
  return classifyConfigWritePath(raw).allowed;
}

/** Mode a protected file is always written with. */
export const PROTECTED_CONFIG_FILE_MODE = 0o600;

/** Bytes of an existing file the preview / backup will read at most. */
export const MAX_CONFIG_FILE_BYTES = 512 * 1024;

/** Change / backup identifiers: generated server-side, never taken from the model. */
export const CONFIG_CHANGE_ID_REGEX = /^[A-Za-z0-9_-]{8,80}$/;

export const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

/**
 * What a write may expect to find before it replaces the file:
 * - a sha256 hex digest: exactly that content (compare-and-swap against the reviewed preview),
 * - `"absent"`: no file (the preview found none),
 * - `"*"`: anything (no preview was taken, e.g. a protected file whose content is never read).
 */
export type ConfigExpectedBefore = string;

export function normalizeExpectedBefore(value: unknown): ConfigExpectedBefore {
  if (typeof value === "string" && (SHA256_HEX_REGEX.test(value) || value === "absent")) return value;
  return "*";
}
