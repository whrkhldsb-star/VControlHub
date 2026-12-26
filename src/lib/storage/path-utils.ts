import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import { ValidationError } from "@/lib/errors";
import { config } from "@/lib/config/env";
import { t } from "@/lib/i18n/service-translations";
import { findStorageDriverCapabilities } from "./drivers/capabilities";

function getAppSlugForPathExpansion() {
  return config.app.appSlug;
}

/** Default local filesystem namespace for a newly created customer. */
export function tenantStorageBasePath(teamId: string, storageRoot = process.env.STORAGE_ROOT?.trim() || "storage"): string {
  // Persist local roots with forward slashes on every host. Node accepts this
  // form on Windows, and a stable database value keeps seeds, exports and
  // migrations portable between Linux and Windows installations.
  const portableRoot = storageRoot.replace(/\\/g, "/");
  const joined = path.posix.join(portableRoot, "teams", teamId);
  // path.posix.join collapses the double leading slash of a Windows UNC root.
  return portableRoot.startsWith("//") && !joined.startsWith("//")
    ? `/${joined}`
    : joined;
}

/**
 * Expand the portable shell-style placeholders that deployment templates store in
 * default storage roots. systemd/dotenv do not expand `${APP_SLUG:-...}` inside
 * EnvironmentFile values before the app reads them, so runtime file operations
 * must normalize the persisted base path before resolving child paths.
 */
export function expandStorageBasePath(basePath: string) {
  const appSlug = getAppSlugForPathExpansion();
  return basePath
    .replace(/\$\{APP_SLUG:-([^}]+)\}/g, (_match, fallback: string) => appSlug || fallback)
    .replace(/\$\{APP_SLUG\}/g, appSlug)
    .replace(/\$APP_SLUG\b/g, appSlug);
}

/**
 * `reason` is a sentence for the user, in the language of the request (Chinese where there is none, as the rest of
 * the backend copy): callers show it as it is. It used to be an English literal for every caller.
 */
export type StoragePathResult =
  | { ok: true; path: string }
  | { ok: false; reason: string };

const INVALID_SEGMENT_CHARS = /[\u0000-\u001f\u007f\\]/;
/**
 * What Windows filesystems refuse in a name — ":" would also address an NTFS
 * alternate data stream of another file. Refused only where the files live on
 * Windows: a Linux name such as "notes: v2.txt" or "a|b" is an ordinary file,
 * and refusing it everywhere left such files out of local sync and unopenable.
 */
const WINDOWS_INVALID_SEGMENT_CHARS = /[:*?"<>|]/;
// Win32 trims trailing dots and maps DOS device stems even when they have a file extension.
const WINDOWS_ALIAS_SEGMENT = /(?:\.$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$))/i;

/** A storage root on a Windows host: "C:/data", "/C:/data" or "C:\\data". */
export function isWindowsStorageBasePath(basePath: string): boolean {
  return /^\/?[A-Za-z]:(?:[\\/]|$)/.test(basePath.trim());
}

/** LOCAL paths follow the filesystem of the control-plane host. */
export function hasCaseInsensitiveLocalPaths(driver: string | undefined): boolean {
  return process.platform === "win32" && findStorageDriverCapabilities(driver)?.transport === "filesystem";
}

/** True when a storage node stores paths on a case-insensitive Windows filesystem (LOCAL on win32 or Windows SFTP). */
export function isCaseInsensitiveStorageNode(node: {
  driver?: string | null;
  basePath?: string | null;
  server?: { operatingSystem?: string | null } | null;
} | null | undefined): boolean {
  if (!node) return false;
  return hasCaseInsensitiveLocalPaths(node.driver ?? undefined)
    || (findStorageDriverCapabilities(node.driver)?.serverBinding === "ssh" && (
      node.server?.operatingSystem === "WINDOWS"
      || Boolean(node.basePath && isWindowsStorageBasePath(node.basePath))
    ));
}

/** True when a name or relative path holds a character Windows does not allow in names. */
export function hasWindowsInvalidNameChars(relativePath: string): boolean {
  return WINDOWS_INVALID_SEGMENT_CHARS.test(relativePath) || relativePath.split("/").some(part => WINDOWS_ALIAS_SEGMENT.test(part));
}
const INVALID_ARCHIVE_ENTRY_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_PATH_LENGTH = 4096;
// A btree index entry holds 2704 bytes at most, and (storageNodeId, relativePath) is unique: a longer path (900 Chinese
// characters are 2700 bytes) made the index write fail, and one such entry failed a whole SFTP sync batch.
export const MAX_STORAGE_PATH_BYTES = 2000;
// Filesystems limit a name in bytes (255 on ext4/xfs), not in UTF-16 units: 86 Chinese characters are 258 bytes.
const MAX_SEGMENT_BYTES = 255;
const utf8 = new TextEncoder();
function segmentTooLong(segment: string): boolean {
  return segment.length > MAX_SEGMENT_BYTES || utf8.encode(segment).length > MAX_SEGMENT_BYTES;
}

/** A segment is an object name. Trimming it would authorize or open a different object. */
export function hasPaddedPathSegment(value: string): boolean {
  return value.split("/").some((segment) => segment !== segment.trim());
}

function validateSegments(rawValue: string, options: { allowEmpty: boolean; windows?: boolean }): StoragePathResult {
  const normalizedInput = rawValue.replace(/\\/g, "/");
  if (hasPaddedPathSegment(normalizedInput)) {
    return { ok: false, reason: t("backend.storagePath.segmentWhitespace") };
  }

  if (!normalizedInput || normalizedInput === ".") {
    return options.allowEmpty
      ? { ok: true, path: "" }
      : { ok: false, reason: t("backend.storagePath.empty") };
  }

  if (normalizedInput.startsWith("/")) {
    return { ok: false, reason: t("backend.storagePath.absolute") };
  }

  if (normalizedInput.length > MAX_PATH_LENGTH || utf8.encode(normalizedInput).length > MAX_STORAGE_PATH_BYTES) {
    return { ok: false, reason: t("backend.storagePath.tooLong") };
  }

  const segments = normalizedInput
    .split("/")
    .filter(Boolean);

  if (segments.length === 0) {
    return options.allowEmpty
      ? { ok: true, path: "" }
      : { ok: false, reason: t("backend.storagePath.empty") };
  }

  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      return { ok: false, reason: t("backend.storagePath.dotSegments") };
    }
    if (segmentTooLong(segment)) {
      return { ok: false, reason: t("backend.storagePath.segmentTooLong") };
    }
    if (INVALID_SEGMENT_CHARS.test(segment)) {
      return { ok: false, reason: t("backend.storagePath.illegalChars") };
    }
    // This process's own files (LOCAL nodes) live on Windows.
    if ((options.windows ?? process.platform === "win32") && hasWindowsInvalidNameChars(segment)) {
      return { ok: false, reason: t("backend.storagePath.windowsChars") };
    }
  }

  const normalized = path.posix.normalize(segments.join("/"));
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized)
  ) {
    return { ok: false, reason: t("backend.storagePath.outOfBounds") };
  }

  return { ok: true, path: normalized };
}

export function normalizeStorageRelativePath(value: string | null | undefined): StoragePathResult {
  return validateSegments(value ?? "", { allowEmpty: false });
}

export function normalizeStorageTargetDirectory(value: string | null | undefined, windows?: boolean): StoragePathResult {
  return validateSegments(value ?? "", { allowEmpty: true, windows });
}

export function normalizeStorageEntryName(value: string | null | undefined): StoragePathResult {
  const raw = value ?? "";
  if (!raw) return { ok: false, reason: t("backend.storagePath.nameEmpty") };
  if (raw.includes("/") || raw.includes("\\")) {
    return { ok: false, reason: t("backend.storagePath.nameHasSeparator") };
  }
  return validateSegments(raw, { allowEmpty: false });
}

export function joinStoragePath(directory: string | null | undefined, name: string | null | undefined): StoragePathResult {
  const dir = normalizeStorageTargetDirectory(directory);
  if (!dir.ok) return dir;
  const entryName = normalizeStorageEntryName(name);
  if (!entryName.ok) return entryName;
  return { ok: true, path: dir.path ? `${dir.path}/${entryName.path}` : entryName.path };
}

export function resolveThroughExistingAncestor(absolutePath: string): string | null {
  let current = path.resolve(absolutePath);
  const missingSegments: string[] = [];

  while (true) {
    try {
      return path.resolve(realpathSync.native(current), ...missingSegments);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
      try {
        if (lstatSync(current).isSymbolicLink()) return null;
      } catch (lstatError) {
        const lstatCode = (lstatError as NodeJS.ErrnoException).code;
        if (lstatCode !== "ENOENT" && lstatCode !== "ENOTDIR") return null;
      }
      const parent = path.dirname(current);
      if (parent === current) return null;
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** Prevent tenant-managed local nodes from pointing outside their namespace. */
export function localBasePathBelongsToTenant(basePath: string, teamId: string, storageRoot?: string): boolean {
  const root = path.resolve(expandStorageBasePath(tenantStorageBasePath(teamId, storageRoot)));
  const target = path.resolve(expandStorageBasePath(basePath));
  const lexical = path.relative(root, target);
  if (lexical === ".." || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) return false;
  const realRoot = resolveThroughExistingAncestor(root);
  const realTarget = resolveThroughExistingAncestor(target);
  if (!realRoot || !realTarget) return false;
  const relative = path.relative(realRoot, realTarget);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * True when a `path.relative(root, target)` result leaves the root. Compared
 * segment-wise: a plain `startsWith("..")` also rejected legitimate entries
 * whose own name begins with two dots, such as `..cache`.
 */
function escapesRoot(relativeToRoot: string): boolean {
  return relativeToRoot === ".." || relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot);
}

export function resolveStoragePathWithinBase(basePath: string, relativePath: string | null | undefined): StoragePathResult {
  const normalizedPath = normalizeStorageRelativePath(relativePath);
  if (!normalizedPath.ok) {
    return normalizedPath;
  }

  const allowedRoot = path.resolve(expandStorageBasePath(basePath));
  const absolutePath = path.resolve(allowedRoot, normalizedPath.path);
  const relativeToRoot = path.relative(allowedRoot, absolutePath);

  if (escapesRoot(relativeToRoot)) {
    return { ok: false, reason: t("backend.storagePath.outOfBounds") };
  }

  // Lexical containment alone is insufficient when an existing component is
  // a symlink. Resolve the nearest existing ancestor for both paths so a link
  // inside the storage root cannot redirect reads or writes outside it.
  const realRoot = resolveThroughExistingAncestor(allowedRoot);
  const realTarget = resolveThroughExistingAncestor(absolutePath);
  if (!realRoot || !realTarget) {
    return { ok: false, reason: t("backend.storagePath.unresolvable") };
  }
  const relativeToRealRoot = path.relative(realRoot, realTarget);
  if (escapesRoot(relativeToRealRoot)) {
    return { ok: false, reason: t("backend.storagePath.outOfBounds") };
  }
  // Path grants are matched on the lexical path, so a link inside the root
  // to a sibling directory (a/link -> ../b) would let a grant on `a` reach
  // `b`. The physical location must be the lexical one: no link hop below
  // the root (the root itself may be a link).
  const sameLocation = process.platform === "win32"
    ? relativeToRealRoot.toLowerCase() === relativeToRoot.toLowerCase()
    : relativeToRealRoot === relativeToRoot;
  if (!sameLocation) {
    return { ok: false, reason: t("backend.storagePath.symlink") };
  }

  return { ok: true, path: absolutePath };
}

export function resolveLocalAbsolutePath(basePath: string, relativePath: string) {
  const resolved = resolveStoragePathWithinBase(basePath, relativePath);
  if (!resolved.ok) {
    throw new ValidationError(t("backend.storage.invalidPath"));
  }
  return resolved.path;
}

export function isSafeArchiveEntryPath(value: string | null | undefined): boolean {
  // Backslashes read as separators, as extraction treats them: the
  // listing and the extraction must agree on which members exist. A colon is
  // an ordinary character on POSIX ("10:30.log"); only a drive letter is refused.
  const normalizedInput = (value ?? "").trim().replace(/\\/g, "/");
  if (/^[A-Za-z]:/.test(normalizedInput)) return false;
  if (
    !normalizedInput ||
    normalizedInput.length > MAX_PATH_LENGTH ||
    normalizedInput.startsWith("/") ||
    path.win32.isAbsolute(normalizedInput) ||
    // Checked before normalize collapses it: "folder/../x" is an escape attempt, not "x".
    normalizedInput.split("/").includes("..")
  ) return false;

  const normalized = path.posix.normalize(normalizedInput);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    return false;
  }

  const segments = normalized.split("/").filter(Boolean);
  return segments.every((segment) => (
    segment !== "." &&
    segment !== ".." &&
    !segmentTooLong(segment) &&
    !INVALID_ARCHIVE_ENTRY_CHARS.test(segment)
  ));
}

export function sanitizeArchiveEntries<T extends { name: string }>(entries: T[]): T[] {
  return entries.filter((entry) => isSafeArchiveEntryPath(entry.name));
}
