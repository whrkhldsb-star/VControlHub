
export function isBidirectionalSyncType(syncType: string | null | undefined): boolean {
  return (syncType ?? "").toUpperCase() === "BIDIRECTIONAL";
}

/**
 * Orphan deletion is unsafe for two-way merge — always disabled for BIDIRECTIONAL.
 *
 * Every one-way type, MIRROR included, deletes on the target only when the job
 * says so. MIRROR used to force this on, so a job created with the "delete
 * files missing from the source" box unchecked still ran `rsync --delete` and
 * removed whatever the target held beyond the source (S3-P0-1).
 */
export function effectiveDeleteOrphans(
  syncType: string | null | undefined,
  deleteOrphans: boolean,
): boolean {
  if (isBidirectionalSyncType(syncType)) return false;
  return deleteOrphans === true;
}

/** Required storage operations on each endpoint of a sync leg. */
export function syncEndpointAccess(syncType: string, deleteOrphans: boolean, reverse = false) {
  const bidirectional = isBidirectionalSyncType(syncType);
  type Operation = "read" | "write" | "delete";
  const source: Operation[] = reverse ? ["write"] : bidirectional ? ["read", "write"] : ["read"];
  const target: Operation[] = reverse ? ["read"] : [
    ...(bidirectional ? ["read" as const] : []), "write",
    ...(effectiveDeleteOrphans(syncType, deleteOrphans) ? ["delete" as const] : []),
  ];
  return {
    source: { operations: source, unmeteredTreeWrite: source.includes("write") },
    target: { operations: target, unmeteredTreeWrite: target.includes("write") },
  };
}

/** Directories a run that deletes what the source lacks must never be pointed at (the directory itself, not below it). */
export const PROTECTED_DELETE_TARGETS = new Set([
  "/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/opt", "/proc", "/root", "/run", "/sbin", "/srv", "/sys", "/usr", "/var",
]);

/** An orphan-deleting sync into one of these would empty the system directory of everything the source does not hold. */
export function isProtectedDeleteTarget(targetPath: string): boolean {
  return PROTECTED_DELETE_TARGETS.has(normalizeSyncEndpointPath(targetPath));
}

/** Lexical normalization shared by the browser and server endpoint policy. */
export function normalizeSyncEndpointPath(raw: string): string {
  const path = raw.trim().replace(/\\/g, "/") || "/";
  const absolute = path.startsWith("/");
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length && segments.at(-1) !== "..") segments.pop();
      else if (!absolute) segments.push(segment);
    } else segments.push(segment);
  }
  return (absolute ? "/" : "") + segments.join("/") || ".";
}

/** Copying into a descendant recurses; mirroring into an ancestor can delete the source. */
export function syncEndpointsOverlap(input: {
  sourceServerId: string;
  targetServerId: string;
  sourcePath: string;
  targetPath: string;
}): boolean {
  if (input.sourceServerId !== input.targetServerId) return false;
  const source = normalizeSyncEndpointPath(input.sourcePath);
  const target = normalizeSyncEndpointPath(input.targetPath);
  const contains = (parent: string, child: string) => parent === "."
    ? !child.startsWith("/") && child !== ".." && !child.startsWith("../")
    : child.startsWith(parent === "/" ? "/" : `${parent}/`);
  return source === target || contains(source, target) || contains(target, source);
}

export type OneWaySyncStats = {
  totalFiles: number;
  transferredFiles: number;
  totalSize: number;
};

export function mergeSyncStats(
  a: OneWaySyncStats,
  b?: OneWaySyncStats | null,
): OneWaySyncStats {
  if (!b) return a;
  return {
    totalFiles: a.totalFiles + b.totalFiles,
    transferredFiles: a.transferredFiles + b.transferredFiles,
    totalSize: a.totalSize + b.totalSize,
  };
}

export function formatBidirectionalResult(input: {
  forward: OneWaySyncStats;
  reverse: OneWaySyncStats;
  durationMs: number;
}): string {
  const merged = mergeSyncStats(input.forward, input.reverse);
  const secs = Math.max(1, Math.round(input.durationMs / 1000));
  return `Bidirectional OK: A→B ${input.forward.transferredFiles} files / B→A ${input.reverse.transferredFiles} files; total ${merged.transferredFiles} transferred, ${secs}s (newer-wins, no auto-delete)`;
}

export function rsyncFlagsForJob(input: {
  syncType: string;
  deleteOrphans: boolean;
  compress: boolean;
}): string[] {
  // Base archive+verbose only; compression is controlled solely by input.compress
  // (do not bake "z" into the short flags — that made the UI toggle a no-op).
  // --partial keeps an interrupted file's bytes for the next run; --timeout is
  // rsync's own idle limit, so a stalled link fails instead of hanging while a
  // slow-but-moving transfer is left alone (A4-03).
  const flags = ["-av", "--stats", "--partial", "--timeout=300"];
  if (isBidirectionalSyncType(input.syncType)) {
    flags.push("--update"); // skip files that are newer on the receiver
  }
  if (effectiveDeleteOrphans(input.syncType, input.deleteOrphans)) {
    flags.push("--delete");
  }
  if (input.compress) {
    flags.push("--compress");
  }
  return flags;
}
