/**
 * Two-tier path classification for AI `modify_config` / `rollback_config` (R20 Item 5).
 *
 * The REFUSAL tier always runs first: a path it matches is never written, whatever else is true of it.
 *   - malformed / relative / NUL byte / control characters / `..` traversal / directory-shaped paths
 *   - pseudo-filesystems (`/proc`, `/sys`, `/dev`, `/run`, `/var/run`)
 *   - `SENSITIVE_SYSTEM_PATHS` (password hashes, sudoers, host keys, cluster credentials and the platform's
 *     own config backup root, so a change can never rewrite the backups a rollback would trust)
 *   - whole-segment credential stores (`SENSITIVE_PATH_SEGMENTS`: `.ssh`, `.aws`, `.gnupg`, …)
 *
 * Only then the PROTECTED tier: a credential-shaped file name (`SENSITIVE_FILE_NAMES`: `.env`, `*.pem`,
 * `*.key`, …) may be written, but only with every safeguard on: the existing file is never read for the
 * preview, the action is forced to critical risk (explicit acknowledgement, never auto-run), the file is
 * written with mode 0600, and command output is withheld from the model.
 *
 * Pure and dependency-light so the command builder, the preview, the service and tests share one answer.
 */
import {
  SENSITIVE_FILE_NAMES,
  SENSITIVE_PATH_SEGMENTS,
  SENSITIVE_SYSTEM_PATHS,
} from "@/lib/command/sensitive-paths";

export type ConfigRefusalReason =
  | "malformed"
  | "relative"
  | "null_byte"
  | "traversal"
  | "pseudo_filesystem"
  | "sensitive_system_path"
  | "sensitive_segment";

export type ConfigPathClassification =
  | { allowed: false; tier: "refused"; reason: ConfigRefusalReason; path: string | null }
  | { allowed: true; tier: "protected" | "standard"; protected: boolean; path: string };

/** Longest absolute path accepted (PATH_MAX on Linux). */
export const MAX_CONFIG_PATH_LENGTH = 4_096;

/** `/var/run` is a symlink to `/run` on every current distribution, so it is refused with it. */
const PSEUDO_FILESYSTEMS = /^\/(?:proc|sys|dev|run|var\/run)(?:\/|$)/;

/** High-impact dynamic-loader / PAM paths that must never be overwritten by `modify_config`. */
const REFUSED_CONFIG_SYSTEM_PATHS = /^\/etc\/(?:ld\.so\.preload|pam\.d(?:\/.*)?)$/;

/** The characters a config path may contain (the same set the command builder always accepted). */
const CONFIG_PATH_CHARS = /^[/A-Za-z0-9._+@:-]+$/;

function refused(reason: ConfigRefusalReason, path: string | null = null): ConfigPathClassification {
  return { allowed: false, tier: "refused", reason, path };
}

/**
 * Canonicalize and classify a config path. Never throws.
 *
 * Canonical form collapses `//` and `/./` so `//etc/shadow` and `/etc/./shadow` meet the same rules as
 * `/etc/shadow`; `..` is refused outright rather than resolved.
 */
export function classifyConfigWritePath(raw: unknown): ConfigPathClassification {
  if (typeof raw !== "string") return refused("malformed");
  if (raw.includes("\0")) return refused("null_byte");
  const value = raw.trim();
  if (!value || value.length > MAX_CONFIG_PATH_LENGTH) return refused("malformed");
  if (/[\u0000-\u001f\u007f]/.test(value)) return refused("malformed");
  if (!value.startsWith("/")) return refused("relative");
  const rawSegments = value.split("/");
  if (rawSegments.some((segment) => segment === "..")) return refused("traversal");
  if (!CONFIG_PATH_CHARS.test(value)) return refused("malformed");
  // A path naming a directory (or the root) is not a file that can be replaced.
  if (value.endsWith("/")) return refused("malformed");
  const segments = rawSegments.filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0) return refused("malformed");
  const path = `/${segments.join("/")}`;

  // ── Refusal tier (always before the protected tier) ──
  if (PSEUDO_FILESYSTEMS.test(path)) return refused("pseudo_filesystem", path);
  if (SENSITIVE_SYSTEM_PATHS.test(path) || REFUSED_CONFIG_SYSTEM_PATHS.test(path)) {
    return refused("sensitive_system_path", path);
  }
  const hitsSegment = segments.some(
    (segment, index) =>
      SENSITIVE_PATH_SEGMENTS.has(segment) ||
      SENSITIVE_PATH_SEGMENTS.has(`${segment}/${segments[index + 1] ?? ""}`),
  );
  if (hitsSegment) return refused("sensitive_segment", path);

  // ── Protected tier ──
  const name = segments.at(-1) ?? "";
  if (SENSITIVE_FILE_NAMES.test(name)) {
    return { allowed: true, tier: "protected", protected: true, path };
  }
  return { allowed: true, tier: "standard", protected: false, path };
}

/**
 * A `modify_config` / `rollback_config` of a credential-shaped (protected-tier) file: always critical, needs an
 * explicit acknowledgement, never auto-runs, and its output is withheld from the model.
 */
export function isProtectedConfigAction(actionType: string, params: Record<string, unknown>): boolean {
  if (actionType !== "modify_config" && actionType !== "rollback_config") return false;
  const classification = classifyConfigWritePath(params.configPath);
  return classification.allowed && classification.protected;
}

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
