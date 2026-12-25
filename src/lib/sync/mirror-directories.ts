import path from "node:path/posix";
import { createHash } from "node:crypto";
import { syncEndpointsOverlap } from "./bidirectional";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

// Run in the inspected cwd. mountinfo identifies the backing directory even across bind mounts.
export const describeMirrorDirectory = [
  "echo VCH_SYNC_DIRECTORY",
  "exec 7<. && cat /proc/sys/kernel/random/boot_id || exit 1",
  `awk 'NR == FNR {if ($1 == "mnt_id:") m=$2; next} $1 == m {print $3,$4,$5; found=1; exit} END {if (!found) exit 1}' /proc/self/fdinfo/7 /proc/self/mountinfo || exit 1`,
  "while :; do stat -Lc '%d:%i' . || exit 1; [ . -ef / ] && break; cd -P .. || exit 1; done",
].join("\n");

export function parseMirrorDirectory(directory: string, output: string) {
  const [boot, mount, ...ancestors] = output.split("\nVCH_SYNC_DIRECTORY\n")[1]?.trimEnd().split("\n") ?? [];
  const [device, root, mountPoint] = (mount ?? "").split(" ").map(field =>
    field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))));
  if (!boot || !/^[\da-f-]{36}$/i.test(boot) || !device || !/^\d+:\d+$/.test(device)
    || !root?.startsWith("/") || !mountPoint?.startsWith("/") || !ancestors.length
    || ancestors.some(id => !/^\d+:\d+$/.test(id))) throw new Error("Missing mirror directory identity");
  const relative = path.relative(mountPoint, directory);
  if (relative === ".." || relative.startsWith("../")) throw new Error("Mirror directory moved during inspection");
  return { boot, device, path: path.join(root, relative), ancestors, id: ancestors[0]! };
}

export function mirrorDirectoryIdentities(sourcePath: string, sourceOutput: string, targetPath: string, targetOutput: string) {
  const source = parseMirrorDirectory(sourcePath, sourceOutput);
  const target = parseMirrorDirectory(targetPath, targetOutput);
  if (source.boot === target.boot && (source.ancestors.includes(target.id) || target.ancestors.includes(source.id)
    || syncEndpointsOverlap({ sourceServerId: source.device, targetServerId: target.device, sourcePath: source.path, targetPath: target.path }))) {
    throw new ValidationError(t("backend.sync.sourceAndTargetEndpointsMustDiffer"));
  }
  return { sourceIdentity: source.id, targetIdentity: target.id };
}

// Refuse an incomplete inventory; ordinary copies and two-way sync do not inventory either tree.
export const MIRROR_ROSTER_BYTES = 1024 * 1024;
// GNU find's %y is one ASCII type letter. This record sorts after every entry in the C locale,
// so a transport that clips stdout exactly at a record boundary cannot look complete.
export const MIRROR_ROSTER_END = "~VCH_MIRROR_COMPLETE";
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

export function readMirrorRoster(encoded: string) {
  const data = Buffer.from(encoded.trim(), "base64");
  const records = data.toString("latin1").split("\0"); // byte-preserving, even for non-UTF8 filenames
  if (data.length > MIRROR_ROSTER_BYTES || records.pop() !== "" || records.pop() !== MIRROR_ROSTER_END) {
    throw new Error("Mirror inventory incomplete or larger than 1 MiB; narrow the sync directories before running.");
  }
  const entries = new Map<string, string>();
  // Size and whole-second mtime, the two things rsync's quick check compares before it copies a file.
  const stats = new Map<string, { size: number; mtime: number }>();
  const manifest: string[] = [], displaced: string[] = [];
  for (const record of records) {
    const space = record.indexOf(" ");
    if (space < 1 || space + 1 >= record.length) throw new Error("Incomplete mirror inventory record");
    const key = record.slice(space + 1);
    if (entries.has(key)) throw new Error("Mirror directory changed during inventory");
    entries.set(key, record[0]!);
    const [, , , size, mtime] = record.slice(0, space).split(":");
    stats.set(key, { size: Number(size) || 0, mtime: Math.floor(Number(mtime) || 0) });
    manifest.push(`${record[0]} ${key}`);
    // Moving a top-level entry aside changes its ctime. Its inode, size and mtime
    // still identify it there. Other runs' private directories are never moved.
    if (!/^\.vch-sync-(stage|prev)-/.test(key)) displaced.push(`${record.slice(0, space).replace(/:[^:]*$/, "")} ${key}`);
  }
  const sortedDigest = (items: string[]) => digest(Buffer.from([...items, MIRROR_ROSTER_END].sort().join("\0") + "\0", "latin1"));
  return { entries, stats, digest: digest(data), manifest: sortedDigest(manifest), displaced: sortedDigest(displaced) };
}

/** How many paths a preview lists of each kind. */
export const SYNC_PREVIEW_PATHS = 100;

/**
 * What a one-way run would change, from the two inventories: the files and links rsync would copy (absent on the
 * target, or another type, size or mtime there) and, for a run that deletes, what it would remove. Directories are
 * created as their files need them and are not counted. Paths are shown as UTF-8, as a person named them.
 */
export function syncChangePlan(source: ReturnType<typeof readMirrorRoster>, target: ReturnType<typeof readMirrorRoster> | undefined, deletes: boolean) {
  const shown = (key: string) => Buffer.from(key, "latin1").toString("utf8");
  // The inventory is sorted by whole record; a person reads the paths in order (bytewise, as `LC_ALL=C ls` would).
  const byPath = (entries: Map<string, string>) => [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const copies: string[] = [];
  let copyCount = 0, bytes = 0;
  for (const [key, type] of byPath(source.entries)) {
    if (type === "d") continue;
    const here = source.stats.get(key)!, there = target?.stats.get(key);
    if (target?.entries.get(key) === type && there && there.size === here.size && there.mtime === here.mtime) continue;
    copyCount++;
    if (type === "f") bytes += here.size;
    if (copies.length < SYNC_PREVIEW_PATHS) copies.push(shown(key));
  }
  const deletions: string[] = [];
  let deleteCount = 0;
  for (const [key, type] of deletes && target ? byPath(target.entries) : []) {
    if (source.entries.get(key) === type) continue;
    deleteCount++;
    if (deletions.length < SYNC_PREVIEW_PATHS) deletions.push(shown(key));
  }
  return { copyCount, bytes, copies, deleteCount, deletions };
}

export function mirrorDeletionPlan(binding: string[], source: ReturnType<typeof readMirrorRoster>, target?: ReturnType<typeof readMirrorRoster>) {
  const targetCount = target?.entries.size ?? 0;
  let deletions = 0;
  for (const [name, type] of target?.entries ?? []) if (source.entries.get(name) !== type) deletions++;
  return { targetCount, deletions, percent: targetCount ? Math.round(1000 * deletions / targetCount) / 10 : 0,
    highLoss: deletions >= 100 && deletions * 2 >= targetCount,
    revision: digest(JSON.stringify([...binding, source.digest, target?.digest ?? "absent"])) };
}
