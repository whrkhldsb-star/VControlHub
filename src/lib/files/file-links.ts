import { findStorageDriverCapabilities } from "@/lib/storage/client";

export function buildSearchHref(path: string, extra?: Record<string, string>) {
  const params = new URLSearchParams();
  if (path) params.set("path", path);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value) params.set(key, value);
    }
  }
  const qs = params.toString();
  return qs ? `/files?${qs}` : "/files";
}

/** The hub's own download route for a file on a node of this driver. */
export function buildNodeDownloadHref(driver: string, nodeId: string, relativePath: string) {
  const capabilities = findStorageDriverCapabilities(driver);
  if (!capabilities) throw new Error("Unsupported storage driver");
  const params = capabilities.transport === "filesystem"
    ? new URLSearchParams({ path: relativePath, ...(nodeId ? { nodeId } : {}) })
    : new URLSearchParams({ nodeId, path: relativePath });
  return `${capabilities.downloadEndpoint}?${params.toString()}`;
}

export function appendDownloadFlag(href: string) {
  return `${href}${href.includes("?") ? "&" : "?"}download=1`;
}

/** Parent folder of a relative path ("a/b/c.png" → "a/b"; root → ""). */
export function containingFolderPath(relativePath: string) {
  const segments = relativePath.split("/").filter(Boolean);
  segments.pop();
  return segments.join("/");
}
