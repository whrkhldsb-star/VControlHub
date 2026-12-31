import { supportsLocalArchives, type FileProp } from "./file-entry-utils";
import { ARCHIVE_NAME_MAX_LENGTH, MAX_ARCHIVE_ENTRIES } from "@/lib/files/operation-limits";

export type FolderProp = {
  name: string;
  displayName?: string;
  path: string;
  entryId?: string | null;
  storageNodeId?: string | null;
  relativePath?: string | null;
  capabilities?: FileProp["capabilities"];
  fileCount: number | string;
  folderCount: number | string;
  sourceKeys: string[];
  sourceValues: string[];
  /** Starred by the viewer. */
  favorite?: boolean;
};

export type FileListSortKey = "name" | "size" | "source" | "updated";
export type FileListSortDir = "asc" | "desc";

export type FileEntryCapabilityFallbacks = {
  canShare?: boolean;
  canCopyToDrive?: boolean;
  canEditLocalFiles: boolean;
  canDelete: boolean;
};

export function entryCanRead(entry: { capabilities?: FileProp["capabilities"] }) {
  return entry.capabilities?.canRead ?? true;
}

export function entryCanWrite(
  entry: { capabilities?: FileProp["capabilities"] },
  fallbacks: Pick<FileEntryCapabilityFallbacks, "canEditLocalFiles">,
) {
  return entry.capabilities?.canWrite ?? fallbacks.canEditLocalFiles;
}

export function entryCanDelete(
  entry: { capabilities?: FileProp["capabilities"] },
  fallbacks: Pick<FileEntryCapabilityFallbacks, "canDelete">,
) {
  return entry.capabilities?.canDelete ?? fallbacks.canDelete;
}

export function folderCanWrite(
  folder: FolderProp,
  fallbacks: Pick<FileEntryCapabilityFallbacks, "canEditLocalFiles">,
) {
  return folder.capabilities?.canWrite ?? fallbacks.canEditLocalFiles;
}

export function getVisibleFiles(files: FileProp[]) {
  return files.filter(
    (file) => file.entryType !== "DIRECTORY" && file.mimeType !== "inode/directory",
  );
}

export function getSelectableFiles(
  files: FileProp[],
  fallbacks: FileEntryCapabilityFallbacks,
) {
  return files.filter(
    (file) => entryCanWrite(file, fallbacks) || entryCanDelete(file, fallbacks)
      || ((fallbacks.canShare || fallbacks.canCopyToDrive) && entryCanRead(file)),
  );
}

export function sortFolders(
  folders: FolderProp[],
  sortKey: FileListSortKey,
  sortDir: FileListSortDir,
) {
  const sorted = [...folders];
  if (sortKey === "name") {
    sorted.sort((a, b) =>
      (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name),
    );
  }
  if (sortDir === "desc") sorted.reverse();
  return sorted;
}

export function sortFiles(
  files: FileProp[],
  sortKey: FileListSortKey,
  sortDir: FileListSortDir,
) {
  const sorted = [...files];
  sorted.sort((a, b) => compareFiles(a, b, sortKey));
  if (sortDir === "desc") sorted.reverse();
  return sorted;
}

function compareFiles(a: FileProp, b: FileProp, sortKey: FileListSortKey) {
  switch (sortKey) {
    case "name":
      return a.name.localeCompare(b.name);
    case "size":
      return Number(BigInt(a.sizeBytes ?? -1) - BigInt(b.sizeBytes ?? -1));
    case "source":
      return a.storageNodeName.localeCompare(b.storageNodeName);
    case "updated":
      return (a.updatedAt ?? "").localeCompare(b.updatedAt ?? "");
    default:
      return 0;
  }
}

export type FileSelectionSummary = {
  effectiveSelectedIds: string[];
  effectiveSelectedIdSet: Set<string>;
  selectedFileEntries: FileProp[];
  selectedCount: number;
  selectedEntriesCanDelete: boolean;
  selectedEntriesCanMove: boolean;
  /** Batch compress is LOCAL-only (server tar); files and folders alike. */
  selectedEntriesCanCompress: boolean;
  /**
   * The selection could be archived but sits (partly) on a node that is not LOCAL: the toolbar shows
   * the action disabled with the reason instead of leaving it out without a word.
   */
  selectedEntriesCompressLocalOnly: boolean;
  allSelected: boolean;
  someSelected: boolean;
  selectableFileIds: string[];
};

export function getSelectionSummary({
  visibleFiles,
  selectableFiles,
  selectedIds,
  selectedScopeMatches,
  fallbacks,
  knownFiles,
}: {
  visibleFiles: FileProp[];
  selectableFiles: FileProp[];
  selectedIds: Set<string>;
  selectedScopeMatches: boolean;
  fallbacks: FileEntryCapabilityFallbacks;
  knownFiles?: FileProp[];
}): FileSelectionSummary {
  const selectableFileIds = selectableFiles.map((file) => file.id);
  const selectableFileIdSet = new Set(knownFiles ? getSelectableFiles(knownFiles, fallbacks).map((file) => file.id) : selectableFileIds);
  const effectiveSelectedIds = selectedScopeMatches
    ? [...selectedIds].filter((id) => selectableFileIdSet.has(id))
    : [];
  const effectiveSelectedIdSet = new Set(effectiveSelectedIds);
  const selectedFileEntries = (knownFiles ?? visibleFiles).filter((file) =>
    effectiveSelectedIdSet.has(file.id),
  );
  const selectedCount = effectiveSelectedIds.length;
  const selectedEntriesCanDelete =
    selectedCount > 0 &&
    selectedFileEntries.every((entry) => entryCanDelete(entry, fallbacks));
  const selectedEntriesCanMove =
    selectedCount > 0 &&
    selectedFileEntries.every((entry) =>
      entryCanWrite(entry, { canEditLocalFiles: fallbacks.canEditLocalFiles }),
    );
  // `/api/files/compress` only supports LOCAL storage nodes, where it archives
  // files and folders (tar recurses into a folder, stores links as links and
  // leaves out what is in the recycle bin). On SFTP (or mixed) selections the
  // action is shown disabled with the reason, never offered to fail with 400.
  const allLocal = selectedFileEntries.every((entry) => supportsLocalArchives(entry.storageNodeDriver));
  const selectedEntriesCanCompress =
    selectedEntriesCanMove &&
    selectedCount <= MAX_ARCHIVE_ENTRIES &&
    allLocal &&
    selectedFileEntries.every((entry) => entry.entryType === "FILE" || entry.entryType === "DIRECTORY");
  const selectedEntriesCompressLocalOnly = selectedEntriesCanMove && !allLocal;
  const allSelected =
    selectableFiles.length > 0 &&
    selectableFileIds.every((id) => effectiveSelectedIdSet.has(id));

  return {
    effectiveSelectedIds,
    effectiveSelectedIdSet,
    selectedFileEntries,
    selectedCount,
    selectedEntriesCanDelete,
    selectedEntriesCanMove,
    selectedEntriesCanCompress,
    selectedEntriesCompressLocalOnly,
    allSelected,
    someSelected: !allSelected && selectableFileIds.some((id) => effectiveSelectedIdSet.has(id)),
    selectableFileIds,
  };
}

/**
 * The name the archive dialog proposes: one entry gives its own name ("logs" → "logs.tar.gz"), several a
 * dated one. The old fixed `selected-<timestamp>.tar.gz` could not be changed at all.
 */
export function defaultArchiveName(names: readonly string[], now = new Date()) {
  if (names.length === 1 && names[0]) return `${names[0]}.tar.gz`;
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `archive-${stamp}.tar.gz`;
}

/** The rule of the compress API's `outputName`: a plain name, no folder, no NUL, at most 120 characters. */
export function isValidArchiveName(name: string) {
  const value = name.trim();
  return value.length > 0
    && value.length <= ARCHIVE_NAME_MAX_LENGTH
    && !/[/\\\0]/.test(value)
    && value !== "."
    && value !== "..";
}
