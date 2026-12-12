import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
const mocks = vi.hoisted(() => ({recycled:vi.fn(),nodes:vi.fn(),entries:vi.fn(),stats:vi.fn(),query:vi.fn(),counts:vi.fn(),capabilities:vi.fn(),permission:vi.fn(),
  localNode:vi.fn(),localSync:vi.fn(),sftpNode:vi.fn(),sftpSync:vi.fn(),webdavNode:vi.fn(),webdavSync:vi.fn(),preferences:vi.fn()}));
vi.mock("@/lib/db",() => ({prisma:{fileEntry:{findFirst:mocks.recycled},filePreference:{findMany:mocks.preferences}}}));
vi.mock("@/lib/storage/service-nodes",() => ({listStorageNodes:mocks.nodes}));
vi.mock("@/lib/storage/service-entries",() => ({listFileEntries:mocks.entries}));
vi.mock("@/lib/storage/service-statistics",() => ({getFileIndexStatistics:mocks.stats,getFileIndexStatisticsCached:mocks.stats}));
vi.mock("../listing-query",() => ({queryFileListing:mocks.query,queryFolderCounts:mocks.counts}));
vi.mock("@/lib/auth/authorization",() => ({sessionHasPermission:mocks.permission}));
vi.mock("@/lib/storage/access-control",() => ({getStorageAccessCapabilities:mocks.capabilities,
  getStorageAccessCapabilityKey:({storageNodeId,relativePath}:{storageNodeId:string;relativePath:string}) => `${storageNodeId}:${relativePath}`}));
vi.mock("@/lib/storage/local-sync",() => ({getLocalSyncNode:mocks.localNode,syncLocalDirectoryEntries:mocks.localSync}));
vi.mock("@/lib/storage/sftp-sync",() => ({getSftpSyncNode:mocks.sftpNode,syncSftpDirectoryEntries:mocks.sftpSync}));
vi.mock("@/lib/storage/webdav-sync",() => ({getWebDavSyncNode:mocks.webdavNode,syncWebDavDirectoryEntries:mocks.webdavSync}));
vi.mock("@/lib/storage/readable-scope", () => ({ getReadableStorageScope: async () => null, readableStoragePath: () => true }));
import { getFilesListing } from "../listing-service";
import { listFilesQuerySchema } from "../schema";
const session = {userId:"viewer",username:"viewer",roles:["viewer"],mustChangePassword:false} as SessionPayload;
const node = {id:"node_sftp",name:"Remote",driver:"SFTP",isDefault:true};
const file = {id:"last-file",name:"last.txt",entryType:"FILE",mimeType:"text/plain",relativePath:"docs/last.txt",storageNodeId:node.id,
  size:BigInt(12),sizeLabel:"12 B",previewable:true,localEditable:true,directAccess:{mode:"managed-download",href:"/proxy",fallbackHref:"/fallback",description:"Proxy"},
  storageNode:{...node,serverId:"server_1"},updatedAt:"2026-09-07T00:00:00.000Z"};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.nodes.mockResolvedValue([node]);
  mocks.stats.mockResolvedValue({totalEntries:1208,deletedEntries:12,previewableEntries:1200,remoteDirectoryCount:8});
  mocks.counts.mockResolvedValue(new Map());
  mocks.query.mockResolvedValue({rows:[{storageNodeId:node.id,relativePath:file.relativePath,name:file.name,entryId:file.id,directory:false}],total:1208,page:1});
  mocks.entries.mockResolvedValue([file]);
  mocks.capabilities.mockResolvedValue(new Map([[`${node.id}:${file.relativePath}`,{canRead:true,canWrite:false,canDelete:false}]]));
  mocks.permission.mockReturnValue(false);
  mocks.sftpNode.mockResolvedValue(node);
  mocks.sftpSync.mockResolvedValue({errors:[]});
  mocks.preferences.mockResolvedValue([]);
});
describe("shared files listing",() => {
  it.each([
    [BigInt(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
    [BigInt("9007199254740993"), "9007199254740993"],
    [null, null],
  ])("returns an exact JSON size for %s bytes", async (size, expected) => {
    mocks.entries.mockResolvedValue([{ ...file, size }]);
    const { listing } = await getFilesListing(session, listFilesQuerySchema.parse({ nodeId: node.id }));
    expect(listing.files[0]?.sizeBytes).toBe(expected);
    expect(JSON.parse(JSON.stringify(listing)).files[0].sizeBytes).toBe(expected);
  });

  it("marks the viewer's own starred entries on the page with one query",async () => {
    mocks.preferences.mockResolvedValue([{fileEntryId:file.id}]);
    const {listing} = await getFilesListing(session,listFilesQuerySchema.parse({nodeId:node.id}));
    expect(listing.files[0]?.favorite).toBe(true);
    expect(mocks.preferences).toHaveBeenCalledTimes(1);
    expect(mocks.preferences).toHaveBeenCalledWith({where:{userId:"viewer",fileEntryId:{in:[file.id]},favorite:true},select:{fileEntryId:true}});
  });
  it("names each node's customer and file count for the drive's locations",async () => {
    mocks.nodes.mockResolvedValue([{...node,teamName:"Acme",fileCount:9}]);
    mocks.counts.mockResolvedValue(new Map([[`${node.id}:`,{fileCount:7,folderCount:0}]]));
    const {listing} = await getFilesListing(session,listFilesQuerySchema.parse({nodeId:node.id}));
    expect(listing.nodes[0]).toMatchObject({id:node.id,teamName:"Acme",fileCount:7});
  });
  it("keeps the indexed page visible after shallow SFTP sync fails",async () => {
    const diagnostic = "Scanning /srv/private failed: connect sftp.internal:2222";
    mocks.sftpSync.mockResolvedValue({errors:[diagnostic]});
    mocks.entries.mockResolvedValue([{ ...file, directAccess: { ...file.directAccess, description: diagnostic } }]);
    const {listing} = await getFilesListing(session,listFilesQuerySchema.parse({nodeId:node.id}));
    expect(["同步失败", "Sync failed"]).toContain(listing.syncWarning);
    expect(["网站中转", "Web relay"]).toContain(listing.files[0]?.directAccessDescription);
    expect(JSON.stringify(listing)).not.toContain("sftp.internal");
    expect(listing.stats.totalEntries).toBe(1208);
    expect(listing.files[0]).toMatchObject({id:file.id,storageNodeServerId:null,directAccessFallbackHref:"/fallback",capabilities:{canRead:true,canWrite:false}});
    expect(mocks.entries).toHaveBeenCalledWith(undefined,{ids:[file.id],take:100},session);
    mocks.permission.mockReturnValue(true);
    const manager = await getFilesListing(session,listFilesQuerySchema.parse({nodeId:node.id}));
    expect(manager.listing.syncWarning).toBe(diagnostic);
    expect(manager.listing.files[0]?.storageNodeServerId).toBe("server_1");
  });
  it("hides a directory under a recycled ancestor before listing or refreshing it", async () => {
    mocks.recycled.mockResolvedValue({ id: "trash" });
    await expect(getFilesListing(session, listFilesQuerySchema.parse({ nodeId: node.id, path: "trash/child" }))).rejects.toMatchObject({ status: 404 });
    expect(mocks.sftpSync).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it("syncs for read-only browsing before querying the requested page",async () => {
    await getFilesListing(session,listFilesQuerySchema.parse({nodeId:node.id,path:"docs",page:12,pageSize:50}));
    expect(mocks.sftpSync).toHaveBeenCalledWith({node,remotePath:"docs",recursive:false,maxDepth:1});
    expect(mocks.query).toHaveBeenCalledWith(expect.objectContaining({nodeIds:[node.id],path:"docs",page:12,pageSize:50}));
    expect(mocks.sftpSync.mock.invocationCallOrder[0]).toBeLessThan(mocks.query.mock.invocationCallOrder[0]!);
  });
  it("pages the existing index without remote I/O when sync is disabled",async () => {
    await getFilesListing(session,listFilesQuerySchema.parse({nodeId:node.id,path:"docs",page:2,sync:"0"}));
    expect(mocks.sftpSync).not.toHaveBeenCalled();
    expect(mocks.sftpNode).not.toHaveBeenCalled();
    expect(mocks.query).toHaveBeenCalledWith(expect.objectContaining({page:2}));
  });
  it("normalizes grouped navigation into the node and relative path",async () => {
    const {listing} = await getFilesListing(session,listFilesQuerySchema.parse({path:`Remote__${node.id.slice(0,8)}/docs`}));
    expect(listing.currentPath).toBe("docs");
    expect(listing.nodeIdFilter).toBe(node.id);
    expect(mocks.sftpSync).toHaveBeenCalledWith(expect.objectContaining({remotePath:"docs"}));
  });
  it("opens the overview tile of a node whose name contains a path separator",async () => {
    // The tile's path is the node's group key. With the name used verbatim, "NAS/Media__…" was two path segments,
    // no node matched the first one and the tile answered "directory not found".
    const slashed = {...node,id:"node_slash_1",name:"NAS/Media"};
    mocks.nodes.mockResolvedValue([slashed]);
    mocks.sftpNode.mockResolvedValue(slashed);
    const {listing:overview} = await getFilesListing(session,listFilesQuerySchema.parse({}));
    const tile = overview.folders[0]!;
    expect(tile.displayName).toBe("NAS/Media (SFTP)");
    const {listing} = await getFilesListing(session,listFilesQuerySchema.parse({path:`${tile.path}/docs`}));
    expect(listing.nodeIdFilter).toBe(slashed.id);
    expect(listing.currentPath).toBe("docs");
    expect(tile.path).not.toMatch(/[\\/]/);
  });
  it("returns virtual node roots with aggregate counts and no root mutation capability",async () => {
    mocks.counts.mockResolvedValue(new Map([[`${node.id}:`,{fileCount:1200,folderCount:8}]]));
    const {listing} = await getFilesListing(session,listFilesQuerySchema.parse({}));
    expect(listing.folders[0]).toMatchObject({displayName:"Remote (SFTP)",fileCount:1200,folderCount:8,storageNodeId:null,capabilities:null});
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.sftpSync).not.toHaveBeenCalled();
  });
  it("rejects inaccessible nodes before syncing or querying their contents",async () => {
    await expect(getFilesListing(session,listFilesQuerySchema.parse({nodeId:"other-team"}))).rejects.toThrow("Storage node not found");
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.sftpSync).not.toHaveBeenCalled();
  });
  it("hides a staging directory before an explicit navigation can sync or generate its breadcrumb", async () => {
    const input = listFilesQuerySchema.parse({ nodeId: node.id, path: "docs/.vcontrolhub-webdav-delete-a.staged/nested" });
    await expect(getFilesListing(session, input)).rejects.toMatchObject({ status: 404 });
    expect(mocks.sftpSync).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it.each(["../etc","docs/../../etc","docs/./item"])("rejects traversal %s before synchronization",async (path) => {
    await expect(getFilesListing(session,listFilesQuerySchema.parse({nodeId:node.id,path}))).rejects.toThrow("Invalid directory path");
    expect(mocks.sftpSync).not.toHaveBeenCalled();
  });
  it.each(["LOCAL","WEBDAV","AGENT"])("synchronizes %s with the same page contract",async (driver) => {
    const selected = {...node,driver};
    mocks.nodes.mockResolvedValue([selected]);
    const getNode = driver === "LOCAL" ? mocks.localNode : mocks.webdavNode;
    const sync = driver === "LOCAL" ? mocks.localSync : mocks.webdavSync;
    getNode.mockResolvedValue(selected);
    sync.mockResolvedValue({errors:[]});
    await getFilesListing(session,listFilesQuerySchema.parse({nodeId:node.id,path:"docs"}));
    expect(sync).toHaveBeenCalledWith({node:selected,relativePath:"docs"});
  });
  it("counts SSH-bound and local nodes separately and exposes only local roots to managers", async () => {
    const nodes = ["LOCAL", "SFTP", "WEBDAV", "AGENT"].map(driver => ({
      ...node, id: driver, driver, basePath: `/${driver}`, isDefault: false,
    }));
    mocks.nodes.mockResolvedValue(nodes);
    mocks.permission.mockReturnValue(true);
    const { listing } = await getFilesListing(session, listFilesQuerySchema.parse({}));
    expect(listing.stats).toMatchObject({ totalNodes: 4, localNodeCount: 1, sftpNodeCount: 1 });
    expect(listing.nodes.map(item => item.basePath)).toEqual(["/LOCAL", undefined, undefined, undefined]);
  });
  it("uses the database folder summary and returns only the current tree branch",async () => {
    mocks.query.mockResolvedValue({rows:[{storageNodeId:node.id,relativePath:"docs/nested",name:"nested",entryId:null,directory:true}],total:1,page:1});
    mocks.counts.mockResolvedValue(new Map([[`${node.id}:docs/nested`,{fileCount:1008,folderCount:3}],[`${node.id}:docs`,{fileCount:1200,folderCount:8}]]));
    const {listing} = await getFilesListing(session,listFilesQuerySchema.parse({nodeId:node.id,path:"docs"}));
    expect(listing.files).toEqual([]);
    expect(listing.folders[0]).toMatchObject({name:"nested",fileCount:1008,folderCount:3});
    expect(listing.tree.children[0]).toMatchObject({path:"docs",fileCount:1200,children:[expect.objectContaining({path:"docs/nested",children:[]})]});
    expect(mocks.entries).not.toHaveBeenCalled();
  });
});
