import path from "node:path";

import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { shellQuote } from "@/lib/shell-quote";
import { isWindowsStorageBasePath, normalizeStorageTargetDirectory } from "@/lib/storage";

function windowsRoot(value: string | null | undefined) {
  const root = value?.trim() ?? "";
  return isWindowsStorageBasePath(root) || /^(?:\\\\|\/\/)[^\\/]/.test(root);
}

// Windows OpenSSH uses /C:/folder. Older tasks can also contain /C:\folder.
function portableWindowsPath(value: string) {
  const portable = value.replaceAll("\\", "/");
  return isWindowsStorageBasePath(portable) && !portable.startsWith("/") ? "/" + portable : portable;
}

function normalizeBasePath(basePath: string | null | undefined): string {
  const requested = (basePath ?? "").trim() || "/root/downloads";
  const portable = windowsRoot(requested) ? portableWindowsPath(requested) : requested;
  const withLeadingSlash = portable.startsWith("/") ? portable : "/" + portable;
  const normalized = path.posix.normalize(withLeadingSlash).replace(/\/+$/, "");
  return normalized || "/";
}

function isPathWithinBase(candidate: string, basePath: string): boolean {
  // basePath "/" (whole-disk nodes) must contain every normalized absolute
  // path; the naive `${basePath}/` concat would produce "//" and match nothing.
  if (basePath === "/") return candidate.startsWith("/");
  return candidate === basePath || candidate.startsWith(`${basePath}/`);
}

export function getDownloadTargetRelativePath(
  basePath: string | null | undefined,
  resolvedTargetPath: string,
): string {
  const base = normalizeBasePath(basePath);
  const windows = windowsRoot(basePath);
  const target = windows ? portableWindowsPath(resolvedTargetPath) : resolvedTargetPath;
  const normalizedTarget = path.posix.normalize(target).replace(/\/+$/, "") || "/";

  const withinBase = windows
    ? isPathWithinBase(normalizedTarget.toLowerCase(), base.toLowerCase())
    : isPathWithinBase(normalizedTarget, base);
  if (!withinBase || target.split("/").includes("..")) {
    throw new ValidationError(t("backend.downloads.downloadTargetPathExceedsStorageNodeRoot"));
  }

  const relative = normalizedTarget.slice(base === "/" ? 1 : base.length + 1);
  const checked = normalizeStorageTargetDirectory(relative, windows);
  if (!checked.ok) throw new ValidationError(checked.reason);
  // A literal backslash on a POSIX disk names a different object from the
  // slash-separated path checked by grants. Never redirect a stored task.
  if (checked.path !== relative) throw new ValidationError(t("backend.downloads.downloadTargetPathExceedsStorageNodeRoot"));
  return relative;
}

/**
 * Resolve a download destination directory against a StorageNode basePath.
 *
 * Download UI historically submits absolute paths (usually the node basePath),
 * while API callers may submit relative paths. Absolute paths are accepted only
 * when they already live under the StorageNode basePath. Relative paths are
 * joined to the basePath. Parent traversal and absolute paths outside the base
 * are rejected so remote download commands cannot write elsewhere on the VPS.
 *
 * `nodeRelative`: the caller is shown paths inside the storage node only (no
 * `storage:manage-node`: the node's root on the VPS is hidden from them, and a
 * task's folder reads "/movies"). What they send back is such a path, so it is
 * taken from the node's root however it is written. Read as an absolute path on
 * the VPS it was refused as outside the root, and those users could neither
 * pick a subfolder nor retry a task that had one.
 */
export function resolveDownloadTargetPath(
  basePath: string | null | undefined,
  requestedPath: string | null | undefined,
  options: { nodeRelative?: boolean } = {},
): string {
  const base = normalizeBasePath(basePath);
  const requested = (requestedPath ?? "").trim().replaceAll("\\", "/");

  if (!requested || requested === "/") {
    return base;
  }

  if (requested.split("/").includes("..")) {
    throw new ValidationError(t("backend.downloads.downloadTargetPathExceedsStorageNodeRoot"));
  }
  const windows = windowsRoot(basePath);
  const portable = windows ? portableWindowsPath(requested) : requested;
  if (!options.nodeRelative && portable.startsWith("/")) {
    return path.posix.join(base, getDownloadTargetRelativePath(basePath, portable));
  }
  const inside = portable.replace(/^\/+/, "");
  const directory = normalizeStorageTargetDirectory(path.posix.normalize(inside), windows);
  if (!directory.ok) throw new ValidationError(directory.reason);
  return path.posix.join(base, directory.path);
}

/** Enter each directory from its verified parent. Only the configured root may be a link. */
export function enterDownloadTargetDirectory(basePath: string, targetPath: string, physicalTargetDir: string): string {
  const root = normalizeBasePath(basePath);
  const relative = getDownloadTargetRelativePath(root, targetPath);
  const parts = relative.split("/").filter(Boolean);
  // The controller resolved the requested file through the storage connection.
  // Carry that same physical root into the shell, including when the root itself is a link.
  const physicalRoot = parts.reduce(parent => path.posix.dirname(parent), physicalTargetDir);
  const components = parts.map(shellQuote).join(" ");
  return [
    "CDPATH=",
    `base_dir=${shellQuote(root)}`,
    `physical_root=${shellQuote(physicalRoot)}`,
    '[ "$(realpath -m -- "$base_dir")" = "$physical_root" ] || exit 65',
    '[ -d "$base_dir" ] || mkdir -p -- "$base_dir" || exit 65',
    'cd -P -- "$base_dir" || exit 65',
    'expected_dir=$(pwd -P) || exit 65',
    '[ "$expected_dir" = "$physical_root" ] || exit 65',
    `for component in ${components}; do`,
    '  [ ! -L "./$component" ] || exit 65',
    '  [ -d "./$component" ] || mkdir -- "./$component" || [ -d "./$component" ] || exit 65',
    '  cd -P -- "./$component" || exit 65',
    '  expected_dir=${expected_dir%/}/$component',
    '  [ "$(pwd -P)" = "$expected_dir" ] || exit 65',
    'done',
    'export expected_dir',
  ].join("\n");
}
