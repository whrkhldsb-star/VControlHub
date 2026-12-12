import { queryFolderCounts } from "@/lib/files/listing-query";
import { getReadableStorageScope } from "./readable-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { listFileEntries, listDeletedFileEntries } from "./service-entries";
import { listStorageNodes } from "./service-nodes";
import { getFileIndexStatistics } from "./service-statistics";
import { storageDriverCapabilities, type StorageDriverName } from "./drivers/capabilities";

type TeamSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

type DirectorySummary = {
  storageNodeId: string;
  storageNodeName: string;
  storageNodeDriver: StorageDriverName;
  path: string;
  name: string;
  itemCount: number;
};

function buildDirectorySummaries(
  entries: Awaited<ReturnType<typeof listFileEntries>>,
) {
  const directories = new Map<string, DirectorySummary>();

  const registerDirectory = (input: {
    storageNodeId: string;
    storageNodeName: string;
    storageNodeDriver: StorageDriverName;
    path: string;
  }) => {
    const normalizedPath = input.path.replace(/^\/+|\/+$/g, "");
    if (!normalizedPath) {
      return;
    }

    const key = `${input.storageNodeId}:${normalizedPath}`;
    const existing = directories.get(key);
    if (existing) {
      existing.itemCount += 1;
      return;
    }

    const segments = normalizedPath.split("/").filter(Boolean);
    directories.set(key, {
      storageNodeId: input.storageNodeId,
      storageNodeName: input.storageNodeName,
      storageNodeDriver: input.storageNodeDriver,
      path: normalizedPath,
      name: segments.at(-1) ?? normalizedPath,
      itemCount: 1,
    });
  };

  for (const entry of entries) {
    const segments = entry.relativePath.split("/").filter(Boolean);
    if (segments.length === 0) {
      continue;
    }

    const limit =
      entry.entryType === "DIRECTORY" ? segments.length : segments.length - 1;
    for (let index = 0; index < limit; index += 1) {
      registerDirectory({
        storageNodeId: entry.storageNode.id,
        storageNodeName: entry.storageNode.name,
        storageNodeDriver: entry.storageNode.driver,
        path: segments.slice(0, index + 1).join("/"),
      });
    }
  }

  return [...directories.values()].sort((left, right) =>
    left.path.localeCompare(right.path),
  );
}

export type { DirectorySummary };

export function summarizeStorageNodes(nodes: readonly { driver: StorageDriverName; isDefault: boolean; name: string }[]) {
  return {
    totalNodes: nodes.length,
    defaultNodeName: nodes.find(node => node.isDefault)?.name ?? "Not configured",
    localNodeCount: nodes.filter(node => storageDriverCapabilities[node.driver].transport === "filesystem").length,
    sftpNodeCount: nodes.filter(node => storageDriverCapabilities[node.driver].serverBinding === "ssh").length,
  };
}

export async function getStorageOverview(session: TeamSession, options: {includeEntries?: boolean} = {}) {
  const [nodes, entries, deletedEntries, readable] = await Promise.all([
    listStorageNodes(session),
    options.includeEntries === false ? Promise.resolve([]) : listFileEntries(undefined, {}, session),
    options.includeEntries === false ? Promise.resolve([]) : listDeletedFileEntries(undefined, {}, session),
    getReadableStorageScope(session),
  ]);
  const remoteDirectories = buildDirectorySummaries(entries);
  const [indexStats, folderCounts] = await Promise.all([
    getFileIndexStatistics(nodes.map(node => node.id), readable),
    readable ? queryFolderCounts(nodes.map(node => ({ storageNodeId: node.id, relativePath: "" })), readable) : null,
  ]);

  return {
    nodes: folderCounts ? nodes.map(node => ({ ...node, fileCount: folderCounts.get(node.id + ":")?.fileCount ?? 0 })) : nodes,
    entries,
    deletedEntries,
    remoteDirectories,
    stats: {
      ...indexStats,
      ...summarizeStorageNodes(nodes),
    },
  };
}
