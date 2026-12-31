import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ShareFilePicker as Picker } from "../share-file-picker";
import { ApiError } from "@/lib/http/api-client-error";
import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { expectTouchTarget } from "@/test/ui-assertions";

const refresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

const getMock = vi.mocked(api.get);
const postMock = vi.mocked(api.post);

const EMPTY = "当前目录没有可分享条目";
const identity = { expectedUserId: "owner", expectedTeamId: "team" };
const options = { ...identity, signal: expect.any(AbortSignal) };
function ShareFilePicker({ nodes }: { nodes: React.ComponentProps<typeof Picker>["nodes"] }) {
  return <Picker nodes={nodes} identity={identity} />;
}

describe("ShareFilePicker", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    getMock.mockReset();
    postMock.mockReset();
    refresh.mockReset();
  });
  it("does not call a folder empty when its listing could not be loaded", async () => {
    const user = userEvent.setup();
    getMock.mockRejectedValueOnce(new Error("存储节点不可达"));
    render(<ShareFilePicker nodes={[{id:"node_1",name:"Storage",driver:"LOCAL"}]} />);
    expect(await screen.findByText("存储节点不可达")).toBeInTheDocument();
    // "No files or folders here" under the reason said the opposite of it.
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();

    // Loaded again and really empty: now it says so.
    getMock.mockResolvedValueOnce({currentPath:"",nodeIdFilter:"node_1",folders:[],nodes:[],files:[]});
    await user.click(screen.getByRole("button",{name:/刷新当前目录/}));
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    expect(screen.queryByText("存储节点不可达")).not.toBeInTheDocument();
  });
  it("keeps selections while browsing later file pages",async () => {
    const user = userEvent.setup();
    const response = (page:number,name:string) => ({currentPath:"",nodeIdFilter:"node_1",folders:[],nodes:[],pagination:{page,pageSize:100,totalItems:1208,totalPages:13},
      files:[{id:name,name,relativePath:name,entryType:"FILE",storageNodeId:"node_1"}]});
    getMock.mockResolvedValueOnce(response(1,"first.txt")).mockResolvedValueOnce(response(2,"later.txt"));
    render(<ShareFilePicker nodes={[{id:"node_1",name:"Storage",driver:"LOCAL"}]} />);
    await user.click(await screen.findByLabelText("选择文件 first.txt"));
    await user.click(screen.getByRole("button",{name:"下一页"}));
    await user.click(await screen.findByLabelText("选择文件 later.txt"));
    expect(screen.getByRole("heading",{name:"已选择 2 项"})).toBeVisible();
    expect(getMock.mock.calls[1]?.[0]).toBe("/api/files/list?nodeId=node_1&page=2&sync=0");
  });

  it("creates selected folder and file links and lets the last copy write and report its own result", async () => {
    const user = userEvent.setup();
    getMock
      .mockResolvedValueOnce({
        currentPath: "",
        nodeIdFilter: "node_1",
        folders: [{ name: "photos", relativePath: "photos", storageNodeId: "node_1" }],
        files: [{ id: "file_1", name: "readme.txt", entryType: "FILE", relativePath: "readme.txt", sizeLabel: "1 KB", storageNodeId: "node_1", storageNodeName: "主存储" }],
        nodes: [{ id: "node_1", name: "主存储", driver: "LOCAL" }],
      });
    postMock
      .mockResolvedValueOnce({ token: "folder-token" })
      .mockResolvedValueOnce({ token: "file-token" });

    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    expect(await screen.findByRole("heading", { name: "在分享中心选择文件" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /文件管理/ })).not.toBeInTheDocument();

    await user.click(await screen.findByLabelText("选择文件夹 photos"));
    await user.click(screen.getByLabelText("选择文件 readme.txt"));
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/share-links", expect.any(Object), options));
    expect(postMock.mock.calls[0]?.[1]).toMatchObject({ storageNodeId: "node_1", path: "photos", entryType: "DIRECTORY", name: "photos" });
    expect(postMock.mock.calls[1]?.[1]).toMatchObject({ fileEntryId: "file_1" });
    expect(postMock.mock.calls[1]?.[1]).not.toHaveProperty("path");
    expect(refresh).toHaveBeenCalled();

    const results = await screen.findByText("已创建，可直接复制：");
    const panel = within(results.closest("div")!);
    const folder = within(panel.getByText(/folder-token/).closest<HTMLElement>("[data-inset]")!);
    const file = within(panel.getByText(/file-token/).closest<HTMLElement>("[data-inset]")!);
    const first = Promise.withResolvers<void>();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockReturnValueOnce(first.promise);
    await user.click(folder.getByRole("button", { name: "复制" }));
    await user.click(file.getByRole("button", { name: "复制" }));
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("/share/folder-token"));
    await act(async () => first.reject(new Error("denied")));
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining("/share/file-token"));
    expect(file.getByRole("button", { name: "已复制" })).toBeVisible();
    expect(folder.getByRole("button", { name: "复制" })).toBeVisible();
    expect(screen.queryByText("复制失败，请选择并复制链接")).not.toBeInTheDocument();
  });

  // The picker sent no policy at all, so every link it made never expired and had no password.
  const oneFile = () => getMock.mockResolvedValueOnce({
    currentPath: "", nodeIdFilter: "node_1", folders: [],
    files: [{ id: "file_1", name: "readme.txt", entryType: "FILE", relativePath: "readme.txt", sizeLabel: "1 KB", storageNodeId: "node_1" }],
    nodes: [{ id: "node_1", name: "主存储", driver: "LOCAL" }],
  });
  const sentBody = () => postMock.mock.calls[0]?.[1];

  it("creates links that expire in 24 hours unless told otherwise", async () => {
    const user = userEvent.setup();
    oneFile();
    postMock.mockResolvedValueOnce({ token: "file-token" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    expect(await screen.findByLabelText("有效期")).toHaveValue("24");
    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/share-links", expect.any(Object), options));
    expect(sentBody()).toMatchObject({ fileEntryId: "file_1", expiresInHours: 24 });
    expect(sentBody()).not.toHaveProperty("password");
    // What the link was made with is shown next to it.
    expect(await screen.findByText("24 小时后过期 · 无需密码")).toBeInTheDocument();
  });

  it("rejects zero and keeps a cleared download limit empty after blur", async () => {
    const user = userEvent.setup();
    oneFile();
    postMock.mockResolvedValueOnce({ token: "file-token" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);
    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    const field = screen.getByLabelText("最大下载次数（空=不限）");
    expect(field).toHaveValue("");
    await user.type(field, "0");
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    expect(field).toHaveValue("0");
    expect(screen.getByText("最大下载次数必须是大于 0 的整数。")).toBeInTheDocument();
    expect(postMock).not.toHaveBeenCalled();
    await user.clear(field);
    await user.tab();
    expect(field).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    await waitFor(() => expect(postMock).toHaveBeenCalledOnce());
    expect(sentBody()).not.toHaveProperty("maxDownloads");
  });

  it("sends the chosen expiry, password and download limit with the link", async () => {
    const user = userEvent.setup();
    oneFile();
    postMock.mockResolvedValueOnce({ token: "file-token" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    await user.selectOptions(screen.getByLabelText("有效期"), "168");
    await user.type(screen.getByLabelText("访问密码（可选）"), "s3cret");
    await user.clear(screen.getByLabelText("最大下载次数（空=不限）"));
    await user.type(screen.getByLabelText("最大下载次数（空=不限）"), "5");
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/share-links", expect.any(Object), options));
    expect(sentBody()).toMatchObject({ expiresInHours: 168, password: "s3cret", maxDownloads: 5 });
    // The password is for these links, not for whatever is shared next.
    await waitFor(() => expect(screen.getByLabelText("访问密码（可选）")).toHaveValue(""));
  });

  it("makes a permanent link only when never expires is chosen, and warns about it", async () => {
    const user = userEvent.setup();
    oneFile();
    postMock.mockResolvedValueOnce({ token: "file-token" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    await user.selectOptions(screen.getByLabelText("有效期"), "never");
    expect(screen.getByText(/永不过期的链接在手动撤销前一直有效/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/share-links", expect.any(Object), options));
    expect(sentBody()).not.toHaveProperty("expiresInHours");
    expect(await screen.findByText("永不过期 · 无需密码")).toBeInTheDocument();
  });

  it("refuses a blank password before any link is created", async () => {
    const user = userEvent.setup();
    oneFile();
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    await user.type(screen.getByLabelText("访问密码（可选）"), "   ");
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    expect(await screen.findByText("访问密码不能只包含空格。")).toBeInTheDocument();
    expect(postMock).not.toHaveBeenCalled();
  });

  // A folder share lists indexed files; when its subfolders could not all be indexed, say so.
  it("says when a folder share's file list may be partial", async () => {
    const user = userEvent.setup();
    getMock
      .mockResolvedValueOnce({ currentPath: "", nodeIdFilter: "node_1", folders: [{ name: "photos", relativePath: "photos", storageNodeId: "node_1" }], files: [], nodes: [] });
    postMock.mockResolvedValueOnce({ token: "folder-token", indexing: { directories: 300, partial: true, errorCount: 0, reasons: ["directoryLimit"] } });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    await user.click(await screen.findByLabelText("选择文件夹 photos"));
    expect(screen.getByText(/创建链接时会自动索引该文件夹的子文件夹/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    expect(await screen.findByText(/分享页列出的文件可能不完整/)).toBeInTheDocument();
  });

  it("renders English copy without mutating storage node names", async () => {
    getMock.mockResolvedValueOnce({
      currentPath: "",
      nodeIdFilter: "node_1",
      folders: [],
      files: [],
      nodes: [{ id: "node_1", name: "本机默认存储", driver: "LOCAL" }],
    });

    render(<ShareFilePicker nodes={[{ id: "node_1", name: "本机默认存储", driver: "LOCAL" }]} />, { locale: "en" });

    expect(await screen.findByRole("heading", { name: "Choose files in Shares" })).toBeInTheDocument();
    expect(screen.getByText("本机默认存储 · Local storage")).toBeInTheDocument();
    expect(await screen.findByText("No shareable items in this folder")).toBeInTheDocument();
    expect(screen.getByText("0 selected")).toBeInTheDocument();
    expect(screen.getByText("Select files or folders on the left")).toBeInTheDocument();
  });

  it.each([false, true])("waits out a 429 for a whole batch unless the view closed (closed %s)", async closed => {
    const user = userEvent.setup();
    const names = ["one.txt", "two.txt"];
    getMock.mockResolvedValueOnce({
      folders: [], files: names.map(name => ({ id: name, name, relativePath: name, storageNodeId: "node_1", entryType: "FILE" })),
    });
    postMock.mockRejectedValueOnce(new ApiError(429, { retryAfterMs: 1000 }))
      .mockResolvedValueOnce({ shares: names.map(fileEntryId => ({ fileEntryId, token: `token-${fileEntryId}` })) });
    const view = render(<ShareFilePicker nodes={[{ id: "node_1", name: "Storage" }]} />);
    for (const name of names) await user.click(await screen.findByLabelText(`选择文件 ${name}`));
    await user.type(screen.getByLabelText("访问密码（可选）"), "secret");
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "创建分享链接" })); });
      expect(screen.getByText(/稍后会自动重试/)).toBeVisible();
      expect(postMock).toHaveBeenCalledExactlyOnceWith("/api/share-links", {
        fileEntryIds: names, password: "secret", expiresInHours: 24, requestId: expect.any(String),
      }, options);
      if (closed) view.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(postMock).toHaveBeenCalledTimes(closed ? 1 : 2);
    } finally {
      vi.useRealTimers();
    }
    if (closed) return;
    await user.click(screen.getByRole("button", { name: "复制全部" }));
    expect(await navigator.clipboard.readText()).toBe(names.map(name => `${name}\n${location.origin}/share/token-${name}`).join("\n\n"));
  });

  it("keeps successful links after a partial failure and retries only remaining selections", async () => {
    const user = userEvent.setup();
    getMock.mockResolvedValueOnce({
      currentPath: "", nodeIdFilter: "node_1", folders: [{ name: "first", relativePath: "first", storageNodeId: "node_1" }], nodes: [],
      files: [{ id: "second", name: "second", relativePath: "second", storageNodeId: "node_1", entryType: "FILE" }],
    });
    postMock.mockResolvedValueOnce({ token: "first-link" }).mockRejectedValueOnce(new Error("second failed"))
      .mockResolvedValueOnce({ token: "second-link" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "Storage" }]} />);
    await user.click(await screen.findByLabelText("选择文件夹 first"));
    await user.click(screen.getByLabelText("选择文件 second"));
    const password = screen.getByLabelText("访问密码（可选）");
    await user.type(password, "batch-password");
    await user.selectOptions(screen.getByLabelText("有效期"), "168");
    await user.type(screen.getByLabelText("最大下载次数（空=不限）"), "3");
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    expect(await screen.findByText("second failed")).toBeInTheDocument();
    expect(screen.getByText(/\/share\/first-link/)).toBeInTheDocument();
    expect(screen.getByLabelText("选择文件夹 first")).not.toBeChecked();
    expect(screen.getByLabelText("选择文件 second")).toBeChecked();
    expect(password).toHaveValue("batch-password");
    expect(refresh).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    expect(await screen.findByText(/\/share\/second-link/)).toBeInTheDocument();
    expect(screen.getByText(/\/share\/first-link/)).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledOnce();
    expect(postMock).toHaveBeenCalledTimes(3);
    expect(postMock.mock.calls[2]?.[1]).toMatchObject({ fileEntryId: "second", password: "batch-password", expiresInHours: 168, maxDownloads: 3 });
    expect(postMock.mock.calls[2]?.[1]).toEqual(postMock.mock.calls[1]?.[1]);
    expect(password).toHaveValue("");
    expect(screen.getAllByText("168 小时后过期 · 需要密码 · 最多下载 3 次")).toHaveLength(2);
    expect(screen.queryByText("batch-password")).not.toBeInTheDocument();
  });

  it("never labels a replacement link as copied when the old copy finishes late", async () => {
    const user = userEvent.setup();
    const writing = Promise.withResolvers<void>();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockReturnValueOnce(writing.promise);
    oneFile();
    postMock.mockResolvedValueOnce({ token: "old-link" }).mockResolvedValueOnce({ token: "new-link" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "Storage" }]} />);
    const file = await screen.findByLabelText("选择文件 readme.txt");
    const create = screen.getByRole("button", { name: "创建分享链接" });
    await user.click(file);
    await user.click(create);
    await user.click(await screen.findByRole("button", { name: "复制" }));
    expect(write).toHaveBeenCalledWith(expect.stringContaining("/share/old-link"));
    await user.click(file);
    await user.click(create);
    await screen.findByText(/\/share\/new-link/);
    await act(async () => writing.resolve());
    expect(screen.queryByRole("button", { name: "已复制" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "复制" }));
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining("/share/new-link"));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeInTheDocument();
  });

  it("keeps created links while browsing folders and discards old copy errors when changing nodes", async () => {
    const user = userEvent.setup();
    const writing = Promise.withResolvers<void>();
    vi.spyOn(navigator.clipboard, "writeText").mockReturnValueOnce(writing.promise);
    const folder = { name: "photos", relativePath: "photos", storageNodeId: "node_1" };
    const empty = { currentPath: "", nodeIdFilter: "node_1", folders: [], files: [], nodes: [] };
    getMock.mockResolvedValueOnce({ ...empty, folders: [folder] })
      .mockResolvedValueOnce({ ...empty, currentPath: "photos" })
      .mockResolvedValueOnce({ ...empty, nodeIdFilter: "node_2" });
    postMock.mockResolvedValueOnce({ token: "folder-link" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "First" }, { id: "node_2", name: "Second" }]} />);
    await user.click(await screen.findByLabelText("选择文件夹 photos"));
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    await user.click(screen.getByRole("button", { name: "photos" }));
    await screen.findByText(EMPTY);
    expect(screen.getByText(/\/share\/folder-link/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "复制" }));
    await user.selectOptions(screen.getByLabelText("存储节点"), "node_2");
    await act(async () => writing.reject(new Error("denied")));
    expect(screen.queryByText(/\/share\/folder-link/)).not.toBeInTheDocument();
    expect(screen.queryByText("复制失败，请选择并复制链接")).not.toBeInTheDocument();
  });

  it("cancels manual refresh when the node changes and ignores its late response", async () => {
    const user = userEvent.setup();
    const listing = (nodeId: string, name: string) => ({
      currentPath: "", nodeIdFilter: nodeId, folders: [], nodes: [],
      files: [{ id: name, name, relativePath: name, storageNodeId: nodeId, entryType: "FILE" }],
    });
    let resolveOld!: (value: unknown) => void;
    let resolveNew!: (value: unknown) => void;
    getMock.mockResolvedValueOnce(listing("node_1", "initial"))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "First" }, { id: "node_2", name: "Second" }]} />);
    await screen.findByLabelText("选择文件 initial");
    await user.click(screen.getByRole("button", { name: "刷新当前目录" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "存储节点" }), "node_2");
    expect(getMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => { resolveOld(listing("node_1", "stale")); });
    expect(screen.queryByLabelText("选择文件 stale")).not.toBeInTheDocument();
    await act(async () => { resolveNew(listing("node_2", "current")); });
    expect(await screen.findByLabelText("选择文件 current")).toBeInTheDocument();
    expect(screen.queryByLabelText("选择文件 stale")).not.toBeInTheDocument();
  });

  it("does not claim clipboard success when browser access is denied", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    getMock.mockResolvedValueOnce({
      currentPath: "", nodeIdFilter: "node_1", folders: [], nodes: [],
      files: [{ id: "f", name: "file", relativePath: "file", storageNodeId: "node_1", entryType: "FILE" }],
    });
    postMock.mockResolvedValueOnce({ token: "copy-link" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "Storage" }]} />);
    await user.click(await screen.findByLabelText("选择文件 file"));
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    await user.click(await screen.findByRole("button", { name: "复制" }));
    expect(await screen.findByText("复制失败，请选择并复制链接")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "已复制" })).not.toBeInTheDocument();
    expect(screen.getByText(/\/share\/copy-link/)).toBeInTheDocument();
  });
  it.each(["刷新当前目录", "创建分享链接", "清空", "根目录"])("offers a touch target for %s", async (name) => {
    oneFile();
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);
    await screen.findByLabelText("选择文件 readme.txt");
    expectTouchTarget(screen.getByRole("button", { name }));
  });
});
