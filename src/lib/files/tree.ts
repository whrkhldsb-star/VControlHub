export function normalizeFilePath(value?: string | null) {
  return (value ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join("/");
}

export function splitFilePath(path: string) {
  return path ? path.split("/").filter(Boolean) : [];
}

export function getStorageNodeGroupKey(node: { id: string; name: string }) {
  // The key is one segment of a virtual path. A separator in the node's name ("NAS/Media") made it two, no node
  // matched the first one, and the node's tile on the overview answered "directory not found".
  return `${node.name.replace(/[\\/]/g, "_")}__${node.id.slice(0, 8)}`;
}

export function resolveStorageNodeGroupedPath(
  path: string,
  nodes: Array<{ id: string; name: string; driver: string }>,
) {
  const segments = splitFilePath(path);
  const [firstSegment, ...rest] = segments;
  if (!firstSegment) return null;
  const node = nodes.find((candidate) => getStorageNodeGroupKey(candidate) === firstSegment);
  if (!node) return null;
  return {
    node,
    groupPath: firstSegment,
    remotePath: rest.join("/"),
  };
}
