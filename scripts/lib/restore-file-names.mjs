// Shared by the offline runner, tar exclusions and the browser-safe storage path filters.
export const uuidGlob = [8, 4, 4, 4, 12].map(length => "[0-9a-f]".repeat(length)).join("-");

export function restoreFileNames(token) {
  const prefix = ".vch-restore-" + token;
  return { staged: prefix + ".new", saved: prefix + ".old" };
}

export const restoreFilePatterns = Object.values(restoreFileNames(uuidGlob));
