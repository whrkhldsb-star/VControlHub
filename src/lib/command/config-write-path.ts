/**
 * Two-tier path classification for AI `modify_config` / `rollback_config`.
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
} from "./sensitive-paths";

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
