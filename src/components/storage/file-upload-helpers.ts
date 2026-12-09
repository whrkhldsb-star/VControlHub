export type StorageUploadNode = { id: string; name: string; driver: string };
export type UploadMessage = { type: "success" | "error"; text: string } | null;
export type BrowserFileWithRelativePath = File & { webkitRelativePath?: string };
export type PathValidationError =
  | "controlChars"
  | "absolutePath"
  | "dotSegments"
  | "segmentTooLong"
  | "pathTooLong";
export type PathResult =
  | { ok: true; path: string }
  | { ok: false; reason: PathValidationError };

export const DEFAULT_NODE = "";
export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
export const MAX_SEGMENT_LENGTH = 255;
export const MAX_PATH_LENGTH = 4096;

export function normalizeRelativePath(input: string): PathResult {
  const value = input.trim();
  if (!value) {
    return { ok: true, path: "" };
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return { ok: false, reason: "controlChars" };
  }
  // : * ? " < > | are ordinary in Linux names, as the server, rename and new
  // folder accept them; a node on Windows refuses them itself. Refused here,
  // such a file could be renamed into place but never uploaded.
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) {
    return { ok: false, reason: "absolutePath" };
  }
  const segments = value
    .replace(/\\/g, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return { ok: false, reason: "dotSegments" };
  }
  if (segments.some((segment) => segment.length > MAX_SEGMENT_LENGTH)) {
    return { ok: false, reason: "segmentTooLong" };
  }
  const path = segments.join("/");
  if (path.length > MAX_PATH_LENGTH) {
    return { ok: false, reason: "pathTooLong" };
  }
  return { ok: true, path };
}

export function getBrowserRelativePath(file: File) {
  const browserFile = file as BrowserFileWithRelativePath;
  return browserFile.webkitRelativePath?.trim() || file.name;
}


/** What to do with an upload whose name is already taken in the folder it goes to. */
export type UploadConflictDecision = "replace" | "rename" | "skip";

/** The first segment of a relative upload name: the file itself, or the folder a dropped folder arrives as. */
export function uploadTopLevelName(relativeName: string) {
  const slash = relativeName.indexOf("/");
  return slash < 0 ? relativeName : relativeName.slice(0, slash);
}

/** "report.pdf" → "report (1).pdf", "photos" → "photos (1)": the first such name nothing in `taken` holds. */
export function uniqueUploadName(name: string, taken: ReadonlySet<string>, directory: boolean) {
  const dot = directory ? -1 : name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let index = 1; index < 10_000; index++) {
    const candidate = `${stem} (${index})${extension}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${stem} (${Date.now()})${extension}`;
}

/** The top-level names of an upload that the folder already holds, in the order they were dropped. */
export function findUploadConflicts(relativeNames: readonly string[], existing: ReadonlySet<string>) {
  const conflicts: string[] = [];
  for (const name of relativeNames) {
    const top = uploadTopLevelName(name);
    if (existing.has(top) && !conflicts.includes(top)) conflicts.push(top);
  }
  return conflicts;
}

/**
 * Apply what was decided for each taken name (S3-P2-3). Skipped uploads are
 * left out, "keep both" gives the upload a free name, and `replace` says
 * whether a file already there may be overwritten: only where the person
 * chose to replace it. Everything else is believed to be new, and the server
 * refuses it rather than overwrite a file nobody was asked about.
 */
export function resolveUploadConflicts<T extends { name: string }>(
  uploads: readonly T[],
  existing: ReadonlySet<string>,
  decisions: Readonly<Record<string, UploadConflictDecision>>,
): Array<T & { replace: boolean }> {
  const taken = new Set(existing);
  for (const upload of uploads) taken.add(uploadTopLevelName(upload.name));
  const renamed = new Map<string, string>();
  const resolved: Array<T & { replace: boolean }> = [];
  for (const upload of uploads) {
    const top = uploadTopLevelName(upload.name);
    const decision = existing.has(top) ? decisions[top] ?? "skip" : null;
    if (decision === "skip") continue;
    if (decision === "rename") {
      let next = renamed.get(top);
      if (!next) {
        next = uniqueUploadName(top, taken, upload.name.length > top.length);
        taken.add(next);
        renamed.set(top, next);
      }
      resolved.push({ ...upload, name: next + upload.name.slice(top.length), replace: false });
      continue;
    }
    resolved.push({ ...upload, replace: decision === "replace" });
  }
  return resolved;
}
