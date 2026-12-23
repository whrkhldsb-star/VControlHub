import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({guard:vi.fn(),permission:vi.fn(),listing:vi.fn(),formOptions:vi.fn(),browser:vi.fn(),manager:vi.fn()}));
vi.mock("@/lib/auth/page-guard",() => ({requirePagePermission:mocks.guard}));
vi.mock("@/lib/auth/authorization",() => ({sessionHasPermission:mocks.permission}));
vi.mock("@/lib/files/listing-service",() => ({getFilesListing:mocks.listing}));
vi.mock("@/app/storage/actions-form-options",() => ({getStorageFormOptions:mocks.formOptions}));
vi.mock("@/lib/i18n/translations",() => ({getServerLocale:async () => "zh",t:(key:string) => key}));
vi.mock("../files-browser-spa",() => ({FilesBrowserSpa:mocks.browser}));
vi.mock("../storage-node-manager",() => ({StorageNodeManager:mocks.manager}));
vi.mock("../files-subpage-nav",() => ({FilesSubpageNav:() => null}));
const probe = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage/health",() => ({scheduleStorageNodeHealthProbe:probe}));
import { NotFoundError } from "@/lib/errors";
import FilesPage from "../page";
const session = {userId:"viewer",username:"viewer",roles:["viewer"]};
const listing = {
  nodeIdFilter:"one",currentPath:"docs",folders:[],files:[{id:"late-file",relativePath:"docs/late.txt",updatedAt:"now"}],
  pagination:{page:12,pageSize:100,totalItems:1208,totalPages:13},searchQuery:"",searchScope:"current",sort:"name",direction:"asc",
  stats:{totalNodes:2,totalEntries:1208,totalItems:1208,deletedEntries:8},
};
beforeEach(() => {
  vi.resetAllMocks();mocks.guard.mockResolvedValue(session);mocks.permission.mockReturnValue(false);
  mocks.listing.mockResolvedValue({listing,nodes:[]});mocks.formOptions.mockResolvedValue({servers:[],nodes:[]});
  mocks.browser.mockImplementation(() => <div data-testid="file-browser" />);
  mocks.manager.mockImplementation(() => null);
});
describe("FilesPage",() => {
  it("renders the same paginated payload as the refresh service",async () => {
    render(await FilesPage({searchParams:Promise.resolve({nodeId:"one",path:"docs",page:"12"})}));
    expect(mocks.guard).toHaveBeenCalledWith("storage:read",{redirectTo:"/files"});
    expect(mocks.listing).toHaveBeenCalledWith(session,expect.objectContaining({nodeId:"one",path:"docs",page:12,pageSize:100}));
    expect(mocks.browser).toHaveBeenCalledWith(expect.objectContaining({initialData:listing}),undefined);
    // Node management sits in the page header now, outside the drive.
    expect(mocks.manager).toHaveBeenCalledWith(expect.objectContaining({canManageNodes:false}),undefined);
  });
  it("opens the drive for an address with parameters that do not parse",async () => {
    // /files?page=0, ?sort=x, an empty ?path= — a hand-edited or outdated link — were answered with the error screen.
    render(await FilesPage({searchParams:Promise.resolve({nodeId:"one",path:"",page:"0",sort:"newest",pageSize:["100","5"]})}));
    expect(mocks.listing).toHaveBeenCalledWith(session,expect.objectContaining({nodeId:"one",page:1,pageSize:100,sort:"name",direction:"asc"}));
    expect(mocks.listing.mock.calls[0]![1].path).toBeUndefined();
    expect(mocks.browser).toHaveBeenCalled();
  });
  it("opens on what is still there for a link to a storage node or folder that is gone, and says so",async () => {
    mocks.listing.mockRejectedValueOnce(new NotFoundError("no such node")).mockRejectedValueOnce(new NotFoundError("no such node"));
    const view = render(await FilesPage({searchParams:Promise.resolve({nodeId:"deleted",path:"docs"})}));
    expect(mocks.listing.mock.calls.map(([,query]) => [query.nodeId,query.path])).toEqual([["deleted","docs"],["deleted",undefined],[undefined,undefined]]);
    expect(view.container).toHaveTextContent("filesPage.linkGone");
    expect(mocks.browser).toHaveBeenCalled();
    view.unmount();
    render(await FilesPage({searchParams:Promise.resolve({nodeId:"one"})}));
    expect(document.body).not.toHaveTextContent("filesPage.linkGone");
    mocks.listing.mockRejectedValue(new Error("database down"));
    await expect(FilesPage({searchParams:Promise.resolve({nodeId:"one"})})).rejects.toThrow("database down");
  });
  it("does not fetch privileged form options for a read-only viewer",async () => {
    await FilesPage({});expect(mocks.formOptions).not.toHaveBeenCalled();
  });
  it("loads storage management options when authorized",async () => {
    mocks.permission.mockReturnValue(true);await FilesPage({});expect(mocks.formOptions).toHaveBeenCalledOnce();
  });
  it("stops before reading any data when the page guard rejects",async () => {
    mocks.guard.mockRejectedValue(new Error("Forbidden"));
    await expect(FilesPage({})).rejects.toThrow("Forbidden");expect(mocks.listing).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });
  it("keeps node connection details from readers who do not manage nodes",async () => {
    // Everyone who could read files got each node's host, port, account, root path and health error.
    const node = {id:"sftp",name:"Backup box",driver:"SFTP",isDefault:false,basePath:"/srv/backup",host:"10.0.0.5",port:22,username:"ops",
      connectionSummary:"ops@10.0.0.5:22 /srv/backup",lastHealthError:"connect ECONNREFUSED 10.0.0.5:22",fileCount:3,healthStatus:"UNHEALTHY",
      directAccess:{mode:"direct-url",description:"10.0.0.5:22",href:"https://files.example/raw",publicBaseUrl:"https://files.example/root"}};
    mocks.listing.mockResolvedValue({listing,nodes:[node]});
    render(await FilesPage({}));
    const reader = mocks.manager.mock.calls[0]![0].nodes[0];
    expect(reader).toMatchObject({id:"sftp",name:"Backup box",driver:"SFTP",fileCount:3,healthStatus:"UNHEALTHY",connectionHidden:true});
    expect(JSON.stringify(reader)).not.toMatch(/10\.0\.0\.5|ops|\/srv\/backup|files\.example/);
    // Whoever manages nodes still gets all of it.
    mocks.permission.mockReturnValue(true);mocks.manager.mockClear();
    render(await FilesPage({}));
    expect(mocks.manager.mock.calls[0]![0].nodes[0]).toMatchObject({host:"10.0.0.5",connectionSummary:"ops@10.0.0.5:22 /srv/backup"});
  });
  it("refreshes stale storage node health in the background (M-1)",async () => {
    // Its only trigger was the signed-in /status page: nodes read "checked 10-04" for weeks.
    await FilesPage({});
    expect(probe).toHaveBeenCalledOnce();
  });
});
