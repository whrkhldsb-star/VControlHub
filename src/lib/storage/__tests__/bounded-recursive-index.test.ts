import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), deleteMany: vi.fn(),
    updateMany: vi.fn(), update: vi.fn(), create: vi.fn(), createMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    fileEntry: model(), storageNode: model(), shareLink: model(), mediaItem: model(), userStorageAccess: model(),
  };
});
const tree = vi.hoisted(() => ({
  /** Folder -> names of its sub-folders, as the storage itself has them. */
  folders: new Map<string, string[]>(),
  synced: [] as string[],
  failing: new Set<string>(),
  csrf: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db }));
const remote = vi.hoisted(() => ({ sftpNode: vi.fn(), sftpSync: vi.fn(), webdavNode: vi.fn(), webdavSync: vi.fn() }));
vi.mock("../sftp-sync", () => ({ getSftpSyncNode: remote.sftpNode, syncSftpDirectoryEntries: remote.sftpSync }));
vi.mock("../webdav-sync", () => ({ getWebDavSyncNode: remote.webdavNode, syncWebDavDirectoryEntries: remote.webdavSync }));
// The recursive index walks with the file manager's own one-folder syncs; here a folder map stands in for the disk.
vi.mock("@/lib/storage/local-sync", () => ({
  getLocalSyncNode: vi.fn(async (id: string) => ({ id, name: id, driver: "LOCAL", basePath: "/srv/files" })),
  syncLocalDirectoryEntries: vi.fn(async ({ relativePath }: { relativePath?: string }) => {
    const dir = relativePath ?? "";
    tree.synced.push(dir);
    if (tree.failing.has(dir)) return { synced: 0, created: 0, updated: 0, deleted: 0, errors: [`Reading ${dir} failed`] };
    return { synced: 1, created: (tree.folders.get(dir) ?? []).length, updated: 0, deleted: 0, errors: [] };
  }),
}));
vi.mock("@/lib/storage/directory-index", () => ({
  readDirectoryIndex: vi.fn(async function* (_nodeId: string, directory: string) {
    yield (tree.folders.get(directory) ?? []).map((name) => ({
      id: `${directory}/${name}`, relativePath: directory ? `${directory}/${name}` : name, isDeleted: false, name,
      entryType: "DIRECTORY", mimeType: "inode/directory", size: null, storageVersion: null, checksumSha256: null,
      updatedAt: new Date(0), deletedAgentRoot: null,
    }));
  }),
}));
import { createRecursiveIndexBudget, directorySyncFor, indexStorageNodes, indexStorageTree } from "@/lib/storage/recursive-index";
import { syncLocalDirectoryEntries } from "../local-sync";
import { scanMediaFromFileEntries } from "@/lib/media/service";

const source = (relative: string) => readFileSync(path.join(process.cwd(), relative), "utf8");

beforeEach(() => {
  vi.clearAllMocks();
  tree.folders.clear();
  tree.synced.length = 0;
  tree.failing.clear();
});

describe("one-folder synchronization", () => {
  const session: Parameters<typeof directorySyncFor>[1] = { userId: "viewer", roles: ["viewer"], currentTeamId: "team" };

  it("restricts an SFTP refresh to the requested directory", async () => {
    const node = { id: "node", driver: "SFTP" };
    remote.sftpNode.mockResolvedValue(node);
    const directory = await directorySyncFor(node, session);
    await directory?.sync("docs");
    expect(remote.sftpNode).toHaveBeenCalledWith(node.id, session);
    expect(remote.sftpSync).toHaveBeenCalledWith({ node, remotePath: "docs", recursive: false, maxDepth: 1 });
  });

  it.each(["LOCAL", "WEBDAV", "AGENT"])("passes the relative path to the %s sync", async driver => {
    const node = { id: "node", driver };
    remote.webdavNode.mockResolvedValue(node);
    const directory = await directorySyncFor(node, session);
    await directory?.sync("docs");
    const sync = driver === "LOCAL" ? syncLocalDirectoryEntries : remote.webdavSync;
    expect(sync).toHaveBeenCalledWith({ node: expect.objectContaining(node), relativePath: "docs" });
  });
});

describe("S3-P1-6 folders are indexed with their subfolders, within bounds, and a partial index is reported", () => {
  const node = { id: "node", driver: "LOCAL" };
  const plant = (folders: Record<string, string[]>) => { for (const [dir, names] of Object.entries(folders)) tree.folders.set(dir, names); };

  it("indexes folders nobody opened, breadth first", async () => {
    plant({ "": ["photos", "docs"], photos: ["2024", "2025"], "photos/2025": ["trip"] });

    const result = await indexStorageTree({ node });

    expect(tree.synced).toEqual(["", "photos", "docs", "photos/2024", "photos/2025", "photos/2025/trip"]);
    expect(result).toMatchObject({ directories: 6, partial: false, reasons: [], errorCount: 0 });
  });

  it("starts at the folder asked for", async () => {
    plant({ "": ["photos", "docs"], photos: ["2024"] });

    await indexStorageTree({ node, relativePath: "photos" });

    expect(tree.synced).toEqual(["photos", "photos/2024"]);
  });

  it("stops at the folder limit and says the index is partial", async () => {
    plant({ "": ["a", "b", "c"], a: ["a1"], b: ["b1"] });

    const result = await indexStorageTree({ node, limits: { maxDirectories: 3 } });

    // The shallow folders came first; what the limit cut off is the deepest part.
    expect(tree.synced).toEqual(["", "a", "b"]);
    expect(result).toMatchObject({ directories: 3, partial: true, reasons: ["directoryLimit"] });
  });

  it("stops at the depth limit and at the time limit, and says so", async () => {
    plant({ "": ["a"], a: ["b"], "a/b": ["c"] });
    const shallow = await indexStorageTree({ node, limits: { maxDepth: 1 } });
    expect(tree.synced).toEqual(["", "a"]);
    expect(shallow).toMatchObject({ partial: true, reasons: ["depthLimit"] });

    tree.synced.length = 0;
    const expired = await indexStorageTree({ node, budget: { ...createRecursiveIndexBudget(), deadline: Date.now() - 1 } });
    expect(tree.synced).toEqual([]);
    expect(expired).toMatchObject({ directories: 0, partial: true, reasons: ["timeLimit"] });
  });

  it("goes on past a folder that cannot be listed, and reports it", async () => {
    plant({ "": ["broken", "fine"], broken: ["never"], fine: ["deep"] });
    tree.failing.add("broken");

    const result = await indexStorageTree({ node });

    expect(tree.synced).toEqual(["", "broken", "fine", "fine/deep"]);
    expect(result).toMatchObject({ partial: true, reasons: ["errors"], errorCount: 1, errors: ["Failed to read storage node"] });
  });

  it("lists only what an access grant lets the session read", async () => {
    plant({ "": ["team-a", "team-b"], "team-a": ["reports"], "team-b": ["secret"] });

    await indexStorageTree({ node, readable: { nodesWithoutGrants: [], grantRules: [{ storageNodeId: "node", pathPrefix: "team-a" }] } });

    expect(tree.synced).toEqual(["team-a", "team-a/reports"]);
  });

  it("shares one budget over several nodes", async () => {
    plant({ "": ["a", "b"] });

    const result = await indexStorageNodes({ nodes: [{ id: "one", driver: "LOCAL" }, { id: "two", driver: "LOCAL" }], limits: { maxDirectories: 4 } });

    expect(result).toMatchObject({ nodes: 2, directories: 4, partial: true, reasons: ["directoryLimit"] });
  });

  it("the media scan indexes subfolders first and returns how far it got", async () => {
    plant({ "": ["photos"], photos: ["2025"] });
    db.storageNode.findMany.mockResolvedValue([{ id: "node", driver: "LOCAL" }]);
    db.fileEntry.findMany.mockResolvedValue([]);
    db.mediaItem.findMany.mockResolvedValue([]);

    const scan = await scanMediaFromFileEntries("user", null, { indexFolders: true });

    expect(tree.synced).toEqual(["", "photos", "photos/2025"]);
    expect(scan.indexing).toMatchObject({ nodes: 1, directories: 3, partial: false });
    // The folders are indexed before the first page of media candidates is read.
    expect(db.storageNode.findMany.mock.invocationCallOrder[0]).toBeLessThan(db.fileEntry.findMany.mock.invocationCallOrder[0]!);

    tree.synced.length = 0;
    const plain = await scanMediaFromFileEntries("user", null);
    expect(tree.synced).toEqual([]);
    // No indexing without the option; the scan now also reports what it created and changed.
    expect(plain).toMatchObject({ scanned: 0, upserted: 0, removed: 0, created: 0, updated: 0 });
    expect(plain).not.toHaveProperty("indexing");
  });

  it("the scan route, the search page and folder shares all go through the bounded indexer and say when it is partial", () => {
    expect(source("src/app/api/media/route.ts")).toContain("scanMediaFromFileEntries(session.userId, session, { indexFolders })");
    expect(source("src/app/media/media-scan-button.tsx")).toContain("mediaScanButton.partialLimit");
    expect(source("src/app/files/unified-file-search.tsx")).toContain("<IndexCoverageNotice");
    const action = source("src/app/api/files/reindex/route.ts");
    expect(action).toContain('permission: "storage:read"');
    expect(action).toContain("indexStorageTree(");
    const shares = source("src/lib/share-link/service.ts");
    expect(shares).toContain("indexShareDirectoryTree(");
    expect(source("src/app/shares/share-file-picker.tsx")).toContain("sharesPage.picker.indexPartial");
  });
});
