/** Basename patterns used by storage writers for in-progress bytes and rollback copies. */
export const WEBDAV_STAGE_PREFIX = ".vcontrolhub-webdav-";
/**
 * A recycled object that stepped aside for a new one of its name lies beside it under this prefix and its row id.
 * Not ".vch-": the file Agent refuses every path with such a segment.
 */
export const RECYCLED_PARKING_PREFIX = ".vcontrolhub-recycled-";
/** A file on its way to another storage node, until it is complete and compared. */
export const TRANSFER_STAGING_PREFIX = ".vch-transfers-";
const uploadHex = "[0-9a-f]";
const uploadUuid = [8, 4, 4, 4, 12].map(length => uploadHex.repeat(length)).join("-");
/** Bytes on their way to a name. Once their writer is gone they hold nothing that is not somewhere else too. */
const writeStagePatterns = [
  ".vch-upload-*.tmp", ".vch-edit-*.tmp", ".vch-write-*.tmp", ".vch-copy-*", ".vch-extract-*.tmp", ".vch-compress-*",
  `${TRANSFER_STAGING_PREFIX}*`,
];
export const storageStagingPatterns = [
  ...writeStagePatterns,
  // What a replacement set aside (perhaps the only copy of the old bytes), recycled objects, the file Agent's stages.
  `${WEBDAV_STAGE_PREFIX}*.staged`, `${RECYCLED_PARKING_PREFIX}*`, ".vch-backup-*", ".vch-publish-*",
  ".vch-upload-" + uploadUuid, ".vch-upload-" + "[a-z0-9_]".repeat(8),
  // Only the offline restore journal can decide which copy to keep after a crash.
  ".vch-restore-" + uploadUuid + ".old", ".vch-restore-" + uploadUuid + ".new",
];

// Keep bracket classes intact when making bsdtar's case-sensitive patterns match Windows names.
const globTokens = /\[[^\]]+\]|\*|./g;
export const localStorageStagingPatterns = process.platform === "win32"
  ? storageStagingPatterns.map(pattern => pattern.replace(globTokens, token => {
      if (token.startsWith("[")) return token.replace(/([a-z]-[a-z])/g, range => range + range.toUpperCase());
      return /^[a-z]$/.test(token) ? `[${token}${token.toUpperCase()}]` : token;
    }))
  : storageStagingPatterns;

const basenamePatterns = (patterns: string[]) => patterns.map(pattern => pattern.replace(globTokens, token => {
  if (token === "*") return "[^/]*";
  if (token === ".") return "\\.";
  return token;
})).join("|");
export const storageStagingPathRegex = `(^|/)(${basenamePatterns(storageStagingPatterns)})(/|$)`;
const stagingPath = new RegExp(storageStagingPathRegex);
const writeStage = new RegExp(`^(${basenamePatterns(writeStagePatterns)})$`);

export function isStorageStagingPath(relativePath: string) {
  return stagingPath.test(relativePath);
}

/** A name the platform writes bytes under before they are published: a file of that name its writer left is litter. */
export function isWriteStageName(name: string) {
  return writeStage.test(name);
}
