import path from "node:path";

/** The spelling the file index stores: "photos/", "/dir//a.zip" and "./" name the same entries as "photos", "dir/a.zip" and "". */
export function normalizeIndexedPath(relativePath: string): string {
  return path.posix.normalize(relativePath).replace(/^\/+|\/+$/g, "").replace(/^\.$/, "");
}

/** "a/b/c" -> ["a", "a/b", "a/b/c"]: the path and every folder above it. */
export function indexedAncestors(relativePath: string) {
  const parts = relativePath.split("/");
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}
