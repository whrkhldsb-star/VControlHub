import path from "node:path";

import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { hasPaddedPathSegment, hasWindowsInvalidNameChars, isWindowsStorageBasePath } from "@/lib/storage/path-utils";

/**
 * Normalize a user-supplied remote path so it is always rooted under the
 * storage node base path. Absolute-looking input such as "/etc/passwd" is
 * treated as a path relative to basePath ("etc/passwd"), not as a filesystem
 * absolute path on the remote VPS.
 */
export function normalizeRemotePath(
  basePath: string,
  requestedPath?: string | null,
): string {
  const base = normalizeAbsoluteBasePath(basePath);
  const normalizedRelative = normalizeRemoteRelativePath(requestedPath);
  // The general rules allow : * ? " < > | (ordinary on Linux). On a Windows
  // host they are invalid, and ":" would write into an alternate data stream.
  if (isWindowsStorageBasePath(basePath) && hasWindowsInvalidNameChars(normalizedRelative)) {
    throw new ValidationError(t("backend.storage.windowsNameCharacters"));
  }

  if (!normalizedRelative) {
    return base;
  }

  const absolutePath = path.posix.normalize(
    path.posix.join(base, normalizedRelative),
  );
  // base === "/" yields join("/", "movies") => "/movies". startsWith("//") is false,
  // so use a root-aware containment check (relative must not escape).
  if (base === "/") {
    if (absolutePath !== "/" && !absolutePath.startsWith("/")) {
      throw new ValidationError(t("backend.storage.pathExceedsNodeRoot"));
    }
    // absolutePath is always under "/" after posix join + relative normalization.
  } else if (absolutePath !== base && !absolutePath.startsWith(`${base}/`)) {
    throw new ValidationError(t("backend.storage.pathExceedsNodeRoot"));
  }

  return absolutePath;
}

export function normalizeRemoteRelativePath(requestedPath?: string | null): string {
  const requested = requestedPath ?? "";
  if (hasPaddedPathSegment(requested)) {
    throw new ValidationError(t("backend.storagePath.segmentWhitespace"));
  }
  // ACL paths treat a backslash as a separator. A POSIX SFTP server treats it as part of the name.
  if (requested.includes("\\")) throw new ValidationError(t("backend.storagePath.illegalChars"));

  if (!requested || requested === "/") {
    return "";
  }

  if (requested.split("/").includes("..")) throw new ValidationError(t("backend.storagePath.dotSegments"));
  const relativeRequest = requested.replace(/^\/+/, "");
  const normalizedRelative = path.posix.normalize(relativeRequest).replace(/\/+$/, "");

  if (
    normalizedRelative === "." ||
    path.posix.isAbsolute(normalizedRelative)
  ) {
    throw new ValidationError(t("backend.storage.pathExceedsNodeRoot"));
  }

  return normalizedRelative;
}

export function normalizeRemoteTargetPath(
  basePath: string,
  requestedPath?: string | null,
): string {
  const normalized = normalizeRemotePath(basePath, requestedPath);
  if (normalized === normalizeAbsoluteBasePath(basePath)) {
    throw new ValidationError(t("backend.storage.targetCannotBeRoot"));
  }
  return normalized;
}

export function toClientStorageError(message = "Remote storage operation failed") {
  return { error: message };
}

function normalizeAbsoluteBasePath(basePath: string) {
  const trimmed = basePath.trim() || "/";
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const normalized = path.posix.normalize(withLeadingSlash).replace(/\/+$/, "");
  return normalized === "" ? "/" : normalized;
}
