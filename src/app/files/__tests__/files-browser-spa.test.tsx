import { mocks, file, baseData, twoNodes, respondWith } from "./files-browser-fixtures";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FilesBrowserSpa } from "../files-browser-spa";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

describe("FilesBrowserSpa", () => {
  it.each([
    ["AGENT", "文件 Agent 未连接或配对已失效"],
    ["SFTP", "SSH handshake timed out"],
    ["WEBDAV", "WebDAV 目录读取失败"],
  ])("offers retry instead of an empty folder after a failed %s read, including on reload", async (driver, syncWarning) => {
    const nodes = [{ ...baseData.nodes[0]!, driver }];
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodes, files: [], syncWarning }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("暂时无法读取目录");
    expect(screen.getByRole("alert")).toHaveTextContent(syncWarning);
    expect(screen.queryByTestId("file-list")).toBeNull();
    expect(screen.queryByRole("button", { name: "上传" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("after.jpg")).toBeVisible();
    expect(fetch).toHaveBeenCalledWith("/api/files/list?path=photos&nodeId=node_1", expect.any(Object));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("marks the indexed rows as stale after navigating to an unreachable node", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(respondWith({ ...baseData, syncWarning: "连接超时" }));
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    fireEvent.click(screen.getByRole("button", { name: "刷新列表" }));
    expect(await screen.findByText("无法刷新目录，当前显示的是上次读取的列表")).toBeVisible();
    expect(screen.getByText("before.jpg")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("after.jpg")).toBeVisible();
  });

  it("labels the search box and switches its scope", async () => {
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    const search = screen.getByRole("searchbox", { name: "搜索文件名" });
    expect(search).toHaveAttribute("placeholder", "在当前目录搜索…");
    fireEvent.change(screen.getByLabelText("搜索范围"), { target: { value: "all" } });
    expect(search).toHaveAttribute("placeholder", "在全部文件中搜索…");
    fireEvent.change(search, { target: { value: "raw" } });
    fireEvent.submit(search.closest("form")!);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith("/api/files/list?path=photos&q=raw&scope=all&nodeId=node_1", expect.any(Object)));
  });

  it("sums up a search without doubling the word before its scope", () => {
    // The sentence supplied "在 … 找到" / "in …" and so did the scope: "在在当前目录找到 0 个结果", "results in in all files".
    const found = { ...baseData, searchQuery: "report", files: [], stats: { ...baseData.stats, totalItems: 0 } };
    const zh = renderWithI18n(<FilesBrowserSpa initialData={found} />);
    expect(screen.getByText("搜索“report”：在当前目录找到 0 个结果")).toBeInTheDocument();
    zh.unmount();
    const everywhere = renderWithI18n(<FilesBrowserSpa initialData={{ ...found, searchScope: "all" }} />);
    expect(screen.getByText("搜索“report”：在全部文件中找到 0 个结果")).toBeInTheDocument();
    everywhere.unmount();
    renderWithI18n(<FilesBrowserSpa initialData={{ ...found, searchScope: "all" }} />, { locale: "en" });
    expect(screen.getByText("Searched “report”: 0 results in all files")).toBeInTheDocument();
  });

  it("searches file contents in the folder on screen and opens a hit's folder", async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockResolvedValueOnce(respondWith({ results: [{ filePath: "/srv/photos/notes.txt", relativePath: "photos/notes/notes.txt", nodeId: "node_1", nodeName: "本机存储", nodeDriver: "LOCAL", snippets: ["hello world"] }], totalMatches: 1, truncated: false }));
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    fireEvent.change(screen.getByLabelText("搜索范围"), { target: { value: "content" } });
    const search = screen.getByRole("searchbox", { name: "搜索文件名" });
    fireEvent.change(search, { target: { value: "hello" } });
    fireEvent.submit(search.closest("form")!);
    expect(await screen.findByText("hello world")).toBeVisible();
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/files/search-content?q=hello&nodeId=node_1&path=photos");
    expect(screen.queryByTestId("file-list")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "photos/notes/notes.txt" }));
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith("/api/files/list?path=photos%2Fnotes&nodeId=node_1", expect.any(Object)));
    await waitFor(() => expect(screen.getByTestId("file-list")).toBeInTheDocument());
  });

  it("refreshes the listing when an upload to this node finishes", async () => {
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    expect(screen.getByText("before.jpg")).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent("storage-upload-completed", { detail: { nodeId: "node_1" } }));
    });
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith("/api/files/list?path=photos&nodeId=node_1", expect.any(Object)));
    await waitFor(() => expect(screen.getByText("after.jpg")).toBeInTheDocument());
  });

  it("keeps the previous list visible when a refresh fails", async () => {
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new Error("文件列表刷新失败"));
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    fireEvent.click(screen.getByRole("button", { name: "刷新列表" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("文件列表刷新失败"));
    expect(screen.getByText("before.jpg")).toBeInTheDocument();
  });

  it("creates a folder in the folder on screen and refreshes", async () => {
    mocks.createFolder.mockResolvedValue({ success: "已创建" });
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    fireEvent.click(screen.getByRole("button", { name: "新建文件夹" }));
    const dialog = screen.getByRole("dialog", { name: "新建文件夹" });
    fireEvent.change(within(dialog).getByLabelText("文件夹名称"), { target: { value: "2026 旅行" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    });
    expect(mocks.createFolder).toHaveBeenCalledWith("/api/files/folders", {
      currentPath: "photos", storageNodeId: "node_1", folderName: "2026 旅行",
    }, { expectedTeamId: null });
    await waitFor(() => expect(screen.getByText("after.jpg")).toBeInTheDocument());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("says what failed when creating a folder throws instead of answering", async () => {
    // What a production build hands the browser for anything thrown on the server.
    const redacted = (digest: string) =>
      Object.assign(new Error("Minified React error #441; visit https://react.dev/errors/441 for the full message or use the non-minified dev environment for full errors and additional helpful warnings."), { digest });
    mocks.createFolder.mockRejectedValueOnce(redacted("2574922165")).mockRejectedValueOnce(redacted("FORBIDDEN"));
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    fireEvent.click(screen.getByRole("button", { name: "新建文件夹" }));
    const dialog = screen.getByRole("dialog", { name: "新建文件夹" });
    fireEvent.change(within(dialog).getByLabelText("文件夹名称"), { target: { value: "2026 旅行" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    });
    expect(dialog).toHaveTextContent("创建文件夹失败");
    expect(dialog).not.toHaveTextContent("Minified React error");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    });
    expect(dialog).toHaveTextContent("缺少权限");
    expect(dialog).not.toHaveTextContent("Minified React error");
  });

  it("asks where to create a folder when no node is open", async () => {
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodeIdFilter: "", currentPath: "", nodes: twoNodes }} />);
    fireEvent.click(screen.getByRole("button", { name: "新建文件夹" }));
    const dialog = screen.getByRole("dialog", { name: "新建文件夹" });
    expect(within(dialog).getByLabelText("目标服务器")).toHaveValue("node_1");
    expect(within(dialog).getByRole("option", { name: /香港 VPS · Acme/ })).toBeInTheDocument();
  });

  it("uploads straight into the open folder, and asks for a node at the root", async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
    const { unmount } = renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    fireEvent.click(screen.getByRole("button", { name: "上传" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "上传文件" }));
    expect(click).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    unmount();
    click.mockRestore();

    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodeIdFilter: "", currentPath: "", nodes: twoNodes }} />);
    fireEvent.click(screen.getByRole("button", { name: "上传" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "上传文件夹" }));
    expect(await screen.findByRole("button", { name: "模拟上传完成" })).toHaveAttribute("data-initial-node-id", "node_1");
  });

  it("queues dropped files for the open folder", async () => {
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    const drive = document.querySelector("[data-file-browser]")!;
    const dropped = new File(["x"], "dropped.png", { type: "image/png" });
    const dataTransfer = { types: ["Files"], files: [dropped], items: [] };
    fireEvent.dragEnter(drive, { dataTransfer });
    expect(screen.getByText("松开鼠标，上传到 /photos")).toBeInTheDocument();
    await act(async () => {
      fireEvent.drop(drive, { dataTransfer });
    });
    // A name the folder does not hold is queued at once, marked as new: the server refuses to replace a
    // file that is there after all.
    await waitFor(() => expect(mocks.enqueue).toHaveBeenCalledWith([{ file: dropped, path: "photos/dropped.png", replace: false }], "node_1"));
    expect(screen.queryByText("松开鼠标，上传到 /photos")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("asks before replacing a file of the same name, once for every name when told so (S3-P2-3)", async () => {
    const listed = { ...baseData, files: [file("file_1", "before.jpg"), file("file_2", "notes.txt")], folders: [] };
    renderWithI18n(<FilesBrowserSpa initialData={listed} />);
    const drive = document.querySelector("[data-file-browser]")!;
    const same = new File(["new"], "before.jpg");
    const notes = new File(["new"], "notes.txt");
    const fresh = new File(["new"], "fresh.txt");
    await act(async () => {
      fireEvent.drop(drive, { dataTransfer: { types: ["Files"], files: [same, notes, fresh], items: [] } });
    });
    // Nothing is sent while the question is open: it used to overwrite both without a word.
    const dialog = await screen.findByRole("dialog", { name: "已有同名项目" });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(within(dialog).getByText("“before.jpg”在此文件夹中已存在。要如何处理？")).toBeVisible();
    expect(within(dialog).getByText("“保留两者”会把新上传的项目自动改名，例如“before (1).jpg”。")).toBeVisible();
    expect(within(dialog).getByText("还有 1 个同名项目待处理")).toBeVisible();
    // Keep both for the first, then replace the second.
    fireEvent.click(within(dialog).getByRole("button", { name: "保留两者" }));
    expect(await screen.findByText("“notes.txt”在此文件夹中已存在。要如何处理？")).toBeVisible();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog", { name: "已有同名项目" })).getByRole("button", { name: "替换" }));
    expect(mocks.enqueue).toHaveBeenCalledWith([
      { file: same, path: "photos/before (1).jpg", replace: false },
      { file: notes, path: "photos/notes.txt", replace: true },
      { file: fresh, path: "photos/fresh.txt", replace: false },
    ], "node_1");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // The same drop again, with one answer for all: skipped names are not uploaded at all.
    mocks.enqueue.mockReset();
    await act(async () => {
      fireEvent.drop(drive, { dataTransfer: { types: ["Files"], files: [same, notes, fresh], items: [] } });
    });
    const again = await screen.findByRole("dialog", { name: "已有同名项目" });
    fireEvent.click(within(again).getByRole("checkbox", { name: "对其余 1 个同名项目执行相同操作" }));
    fireEvent.click(within(again).getByRole("button", { name: "跳过" }));
    expect(mocks.enqueue).toHaveBeenCalledWith([{ file: fresh, path: "photos/fresh.txt", replace: false }], "node_1");

    // Cancelling the question uploads nothing.
    mocks.enqueue.mockReset();
    await act(async () => {
      fireEvent.drop(drive, { dataTransfer: { types: ["Files"], files: [same], items: [] } });
    });
    fireEvent.click(within(await screen.findByRole("dialog", { name: "已有同名项目" })).getByRole("button", { name: "取消上传" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("reads the rest of a long folder before deciding that a name is free (S3-P2-3)", async () => {
    // One page of two hundred shows only part of the folder: the name may be on another page.
    const long = { ...baseData, pagination: { page: 1, pageSize: 100, totalItems: 250, totalPages: 3 } };
    vi.mocked(globalThis.fetch).mockResolvedValue(respondWith({
      folders: [], files: [file("file_9", "elsewhere.txt")], pagination: { page: 1, pageSize: 200, totalItems: 250, totalPages: 1 },
    }));
    renderWithI18n(<FilesBrowserSpa initialData={long} />);
    const drive = document.querySelector("[data-file-browser]")!;
    await act(async () => {
      fireEvent.drop(drive, { dataTransfer: { types: ["Files"], files: [new File(["x"], "elsewhere.txt")], items: [] } });
    });
    expect(await screen.findByText("“elsewhere.txt”在此文件夹中已存在。要如何处理？")).toBeVisible();
    expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining("/api/files/list?nodeId=node_1&page=1&pageSize=200&sync=0&path=photos"), expect.any(Object));
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("leaves a search when Enter is pressed on an emptied box", async () => {
    const found = { ...baseData, searchQuery: "report" };
    renderWithI18n(<FilesBrowserSpa initialData={found} />);
    const search = screen.getByRole("searchbox", { name: "搜索文件名" });
    fireEvent.change(search, { target: { value: "   " } });
    fireEvent.submit(search.closest("form")!);
    // It used to do nothing: the results of "report" stayed until the small "clear" button was found.
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith("/api/files/list?path=photos&nodeId=node_1", expect.any(Object)));
  });

  it("does nothing on Enter in an empty box when no search is active", () => {
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    fireEvent.submit(screen.getByRole("searchbox", { name: "搜索文件名" }).closest("form")!);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("queues names Linux allows, and skips only a file whose path cannot be used (I1-1)", async () => {
    // ": * ? \" < > |" were refused although the server accepts them, and one
    // unusable path discarded the whole dropped batch.
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    const drive = document.querySelector("[data-file-browser]")!;
    const linux = new File(["x"], "会议纪要: v2?.md");
    const broken = new File(["x"], "bad\u0001name.txt");
    const dataTransfer = { types: ["Files"], files: [linux, broken], items: [] };
    fireEvent.dragEnter(drive, { dataTransfer });
    await act(async () => {
      fireEvent.drop(drive, { dataTransfer });
    });
    await waitFor(() => expect(mocks.enqueue).toHaveBeenCalledWith([{ file: linux, path: "photos/会议纪要: v2?.md", replace: false }], "node_1"));
    expect(screen.getByText(/bad\u0001name\.txt/)).toBeInTheDocument();
  });

  it("hands files dropped at the all-locations root to the upload dialog", async () => {
    // The dialog opened to pick a node, but the dropped files were gone.
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodeIdFilter: "", currentPath: "", nodes: twoNodes }} />);
    const drive = document.querySelector("[data-file-browser]")!;
    const dropped = new File(["x"], "dropped.png", { type: "image/png" });
    const dataTransfer = { types: ["Files"], files: [dropped], items: [] };
    fireEvent.dragEnter(drive, { dataTransfer });
    await act(async () => {
      fireEvent.drop(drive, { dataTransfer });
    });
    expect(await screen.findByRole("button", { name: "模拟上传完成" })).toHaveAttribute("data-pending-files", "dropped.png");
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});
