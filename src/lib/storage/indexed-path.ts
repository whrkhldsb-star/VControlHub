import path from "node:path";

/** The spelling the file index stores: "photos/", "/dir//a.zip" and "./" name the same entries as "photos", "dir/a.zip" and "". */
export function normalizeIndexedPath(relativePath: string): string {
  return path.posix.normalize(relativePath).replace(/^\/+|\/+$/g, "").replace(/^\.$/, "");
}

/** "a/b/c" -> ["a", "a/b", "a/b/c"]: the path and every folder above it. */
export function indexedAncestors(relativePath: string) {
  const ancestors = [];
  let end = relativePath.indexOf("/");
  while (end !== -1) {
    ancestors.push(relativePath.slice(0, end));
    end = relativePath.indexOf("/", end + 1);
  }
  ancestors.push(relativePath);
  return ancestors;
}
