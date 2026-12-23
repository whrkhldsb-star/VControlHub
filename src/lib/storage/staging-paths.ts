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
export const storageStagingPatterns = [
  `${WEBDAV_STAGE_PREFIX}*.staged`, `${RECYCLED_PARKING_PREFIX}*`, ".vch-upload-*.tmp",
  ".vch-upload-" + uploadUuid, ".vch-upload-" + "[a-z0-9_]".repeat(8), ".vch-edit-*.tmp", ".vch-write-*.tmp",
  ".vch-copy-*", ".vch-backup-*", ".vch-extract-*.tmp", ".vch-compress-*",
  `${TRANSFER_STAGING_PREFIX}*`, ".vch-publish-*",
];

// Keep bracket classes intact when making bsdtar's case-sensitive patterns match Windows names.
const globTokens = /\[[^\]]+\]|\*|./g;
export const localStorageStagingPatterns = process.platform === "win32"
  ? storageStagingPatterns.map(pattern => pattern.replace(globTokens, token => {
      if (token.startsWith("[")) return token.replace(/([a-z]-[a-z])/g, range => range + range.toUpperCase());
      return /^[a-z]$/.test(token) ? `[${token}${token.toUpperCase()}]` : token;
    }))
  : storageStagingPatterns;

const basenamePatterns = storageStagingPatterns.map(pattern => pattern.replace(globTokens, token => {
  if (token === "*") return "[^/]*";
  if (token === ".") return "\\.";
  return token;
}));
export const storageStagingPathRegex = `(^|/)(${basenamePatterns.join("|")})(/|$)`;
const stagingPath = new RegExp(storageStagingPathRegex);

export function isStorageStagingPath(relativePath: string) {
  return stagingPath.test(relativePath);
}
