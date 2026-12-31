import {
  mocks,
  folder,
  imageFile,
  secondImage,
  archiveFile,
  sftpDirectFile,
  docFile,
  binaryFile,
  renderFileList,
  checkbox,
  row,
  openMore,
  captureDownloads,
} from "./file-list-fixtures";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FileListClient, type FileProp, type FolderProp } from "../file-list-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

describe("FileListClient", () => {
  it("keeps actions in a portal menu that flips above a row near the bottom", async () => {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    renderFileList({ files: [imageFile], folders: [], canShare: true });
    const more = screen.getByRole("button", { name: "更多操作 cover.jpg" });
    vi.spyOn(more, "getBoundingClientRect").mockReturnValue({ x: 720, y: 760, top: 760, right: 752, bottom: 792, left: 720, width: 32, height: 32, toJSON: () => ({}) } as DOMRect);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === more) return { x: 720, y: 760, top: 760, right: 752, bottom: 792, left: 720, width: 32, height: 32, toJSON: () => ({}) } as DOMRect;
      return { x: 0, y: 0, top: 0, right: 200, bottom: 300, left: 0, width: 200, height: 300, toJSON: () => ({}) } as DOMRect;
    });
    fireEvent.click(more);
    const menu = await screen.findByRole("menu", { name: "更多操作 cover.jpg" });
    expect(menu.parentElement).toBe(document.body);
    expect(Number.parseFloat(menu.style.top)).toBeLessThan(760);
    for (const label of ["预览", "下载", "分享", "资料详情", "收藏", "编辑标签…", "重命名", "移动到…", "复制到…", "删除"]) {
      expect(within(menu).getByRole("menuitem", { name: label })).toBeInTheDocument();
    }
  });

  it("opens the same menu on right-click", async () => {
    const { container } = renderFileList({ files: [imageFile], folders: [] });
    fireEvent.contextMenu(row(container, "file_1"), { clientX: 200, clientY: 150 });
    const menu = await screen.findByRole("menu", { name: "更多操作 cover.jpg" });
    expect(menu.style.left).toBe("200px");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "重命名" }));
    expect(screen.getByRole("dialog", { name: "重命名" })).toBeVisible();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("offers extraction for ZIP/tar archives on local nodes only, and says why elsewhere", async () => {
    const sftpArchive: FileProp = { ...archiveFile, id: "file_sftp_zip", name: "remote.zip", relativePath: "photos/remote.zip", storageNodeDriver: "SFTP" };
    renderFileList({ files: [archiveFile, sftpArchive, imageFile], folders: [] });
    expect(within(await openMore("archive.zip")).getByRole("menuitem", { name: /解压到文件夹/ })).toBeEnabled();
    fireEvent.keyDown(document, { key: "Escape" });
    // On an SFTP node the action was missing without a word; it is shown disabled with the reason.
    const remote = within(await openMore("remote.zip")).getByRole("menuitem", { name: /解压到文件夹/ });
    expect(remote).toBeDisabled();
    expect(remote).toHaveTextContent("只有本地存储节点上的压缩包可以在这里解压");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(await openMore("cover.jpg")).queryByRole("menuitem", { name: /解压到文件夹/ })).not.toBeInTheDocument();
  });

  it("offers archive downloads for indexed folders only", async () => {
    const downloads = captureDownloads();
    const groupRoot: FolderProp = { ...folder, name: "local__node_1", displayName: "本机存储", path: "local__node_1", entryId: null, storageNodeId: null, relativePath: null };
    const implicit: FolderProp = { ...folder, name: "docs", displayName: "docs", path: "docs", entryId: null, relativePath: null };
    renderFileList({ files: [], folders: [folder, groupRoot, implicit] });
    const menu = await openMore("photos");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "下载目录归档" }));
    expect(downloads.clicked[0]!.getAttribute("href")).toBe("/api/storage/archive-download?nodeId=node_1&path=photos");
    // A folder known only from its files' paths can just be opened: no menu, no archive.
    expect(screen.queryByRole("button", { name: "更多操作 docs" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "docs" })).toBeInTheDocument();
    downloads.restore();
  });

  it("shows storage nodes at the all-locations root as locations, not folders", () => {
    const nodeRoot: FolderProp = { ...folder, name: "local__node_1", displayName: "本机存储 (LOCAL)", path: "local__node_1", entryId: null, storageNodeId: null, relativePath: null, sourceKeys: ["node_1"], sourceValues: ["本机存储 (LOCAL)"] };
    render(<FileListClient folders={[nodeRoot]} files={[]} canEditLocalFiles canDelete currentPath="" searchQuery="" showSource
      nodes={[{ id: "node_1", name: "本机存储", driver: "LOCAL", teamName: "Acme" }, { id: "node_2", name: "东京", driver: "SFTP", teamName: "平台自用" }]} onFolderClick={vi.fn()} />);
    expect(screen.getByRole("link", { name: "本机存储" })).toHaveAttribute("href", "/files?path=local__node_1");
    expect(screen.getByText("Acme")).toBeInTheDocument();
    expect(screen.queryByText("本机存储 (LOCAL)")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "选择 本机存储" })).not.toBeInTheDocument();
  });

  it("enables select-all when the listing holds only selectable directories", () => {
    renderFileList({ files: [], folders: [folder] });
    const selectAll = screen.getByRole("checkbox", { name: "全选本页" });
    expect(selectAll).toBeEnabled();
    fireEvent.click(selectAll);
    expect(checkbox("photos")).toBeChecked();
  });

  it.each(["list", "grid"])("keeps folder rename, move, download and delete in the %s view", async (mode) => {
    window.localStorage.setItem("app-file-view-mode", mode);
    renderFileList({ files: [], folders: [folder], canDelete: true });
    const menu = await openMore("photos");
    for (const label of ["打开", "下载目录归档", "重命名", "移动到…", "复制到…", "删除"]) {
      expect(within(menu).getByRole("menuitem", { name: label })).toBeInTheDocument();
    }
  });

  it("hides folder mutations when folder capabilities deny them", async () => {
    renderFileList({ files: [], folders: [{ ...folder, capabilities: { canRead: true, canWrite: false, canDelete: false } }], canDelete: true });
    const menu = await openMore("photos");
    expect(within(menu).getByRole("menuitem", { name: "下载目录归档" })).toBeInTheDocument();
    for (const label of ["重命名", "移动到…", "删除"]) expect(within(menu).queryByRole("menuitem", { name: label })).not.toBeInTheDocument();
  });

  it("opens a details drawer with preview, download, share and media actions", async () => {
    renderFileList({ files: [imageFile], folders: [], canShare: true });
    fireEvent.click(within(await openMore("cover.jpg")).getByRole("menuitem", { name: "资料详情" }));
    const dialog = await screen.findByRole("dialog", { name: "cover.jpg" }, { timeout: 5_000 });
    expect(dialog).toHaveAttribute("data-motion", "drawer");
    expect(dialog).toHaveTextContent("photos/cover.jpg");
    expect(dialog).toHaveTextContent("本机存储");
    expect(within(dialog).getByRole("link", { name: "预览 / 在线编辑" })).toHaveAttribute("href", expect.stringContaining("/files/preview?"));
    expect(within(dialog).getByRole("link", { name: "下载文件" })).toHaveAttribute("href", "/api/storage/local?path=photos%2Fcover.jpg&nodeId=node_1&download=1");
    expect(within(dialog).getByRole("link", { name: "在媒体库中查找" })).toHaveAttribute("href", "/media?q=cover.jpg&type=image");
    fireEvent.click(within(dialog).getByRole("button", { name: "分享" }));
    expect(await screen.findByRole("dialog", { name: /创建临时公开分享/ })).toBeVisible();
  });

  it("hides drawer actions when the entry cannot be read", async () => {
    renderFileList({ files: [{ ...imageFile, storageNodeDriver: "SFTP", capabilities: { canRead: false, canWrite: false, canDelete: false } }], folders: [], canShare: true });
    fireEvent.click(within(await openMore("cover.jpg")).getByRole("menuitem", { name: "资料详情" }));
    const dialog = await screen.findByRole("dialog", { name: "cover.jpg" }, { timeout: 5_000 });
    for (const name of ["预览 / 在线编辑", "下载文件", "在媒体库中查找"]) expect(within(dialog).queryByRole("link", { name })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "分享" })).not.toBeInTheDocument();
  });

  it("hides preview, download, delete and selection when capabilities deny access", () => {
    renderFileList({ folders: [], files: [{ ...imageFile, storageNodeDriver: "SFTP", capabilities: { canRead: false, canWrite: false, canDelete: false } }] });
    expect(screen.queryByRole("link", { name: /cover\.jpg/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "选择 cover.jpg" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "下载 cover.jpg" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "全选本页" }));
    expect(screen.queryByText(/已选/)).not.toBeInTheDocument();
  });

  it("opens images in the viewer and steps through the folder", async () => {
    // Name order: beach.png, cover.jpg; the PDF is not part of the viewer.
    renderFileList({ folders: [], files: [imageFile, secondImage, docFile] });
    fireEvent.click(screen.getByRole("link", { name: "beach.png" }));
    const viewer = screen.getByRole("dialog", { name: "beach.png" });
    expect(within(viewer).getByRole("img", { name: "beach.png" })).toHaveAttribute("src", "/api/storage/local?path=photos%2Fbeach.png&nodeId=node_1");
    expect(within(viewer).queryByRole("button", { name: "上一张" })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    const next = await screen.findByRole("dialog", { name: "cover.jpg" });
    expect(within(next).queryByRole("button", { name: "下一张" })).not.toBeInTheDocument();
    fireEvent.click(within(next).getByRole("button", { name: "上一张" }));
    expect(await screen.findByRole("dialog", { name: "beach.png" })).toBeVisible();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("previews other files on their page and shows details for the rest", async () => {
    renderFileList({ folders: [], files: [docFile, binaryFile] });
    fireEvent.click(screen.getByRole("link", { name: "report.pdf" }));
    expect(mocks.push).toHaveBeenCalledWith(expect.stringContaining("/files/preview?"));
    fireEvent.click(screen.getByRole("button", { name: "dump.bin" }));
    expect(await screen.findByRole("dialog", { name: "dump.bin" }, { timeout: 5_000 })).toHaveAttribute("data-motion", "drawer");
  });

  it("marks starred entries", () => {
    renderFileList({ folders: [{ ...folder, favorite: true }], files: [{ ...imageFile, favorite: true }] });
    expect(screen.getAllByLabelText("收藏")).toHaveLength(2);
  });

  it("uses per-entry capabilities for batch actions", () => {
    renderFileList({
      files: [
        { ...imageFile, capabilities: { canRead: true, canWrite: true, canDelete: false } },
        { ...archiveFile, capabilities: { canRead: true, canWrite: false, canDelete: true } },
      ],
    });
    fireEvent.click(checkbox("cover.jpg"));
    const bar = screen.getByRole("region", { name: "文件批量操作" });
    expect(within(bar).getByRole("button", { name: "移动到…" })).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "压缩" })).toBeInTheDocument();
    expect(within(bar).queryByRole("button", { name: "删除" })).not.toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "下载" })).toBeInTheDocument();
    fireEvent.click(checkbox("archive.zip"));
    for (const name of ["移动到…", "压缩", "删除", "下载"]) expect(within(bar).queryByRole("button", { name })).not.toBeInTheDocument();
  });

  // A selection could be moved, copied, compressed and deleted, but not shared.
  it("offers to share a selection of files, and opens one dialog for all of them", () => {
    renderFileList({ files: [imageFile, docFile], folders: [folder], canShare: true });
    fireEvent.click(checkbox("cover.jpg"));
    fireEvent.click(checkbox("report.pdf"));
    const bar = screen.getByRole("region", { name: "文件批量操作" });

    fireEvent.click(within(bar).getByRole("button", { name: "分享" }));

    const dialog = screen.getByRole("dialog", { name: "为 2 个文件创建临时公开分享？" });
    expect(within(dialog).getByText("cover.jpg")).toBeVisible();
    expect(within(dialog).getByText("report.pdf")).toBeVisible();
  });

  it("can share one readable indexed folder with its subfolders, even with read-only access", async () => {
    mocks.post.mockResolvedValueOnce({ token: "folder-token", indexing: { partial: true } });
    renderFileList({ files: [], folders: [{ ...folder, capabilities: { canRead: true, canWrite: false, canDelete: false } }], canShare: true });
    fireEvent.click(checkbox("photos"));
    fireEvent.click(within(screen.getByRole("region", { name: "文件批量操作" })).getByRole("button", { name: "分享" }));
    const dialog = within(screen.getByRole("dialog", { name: "创建临时公开分享？" }));
    expect(dialog.getByText(/子文件夹中的文件，包括之后新增的文件/)).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "创建临时链接" }));
    expect(await dialog.findByText(/子文件夹未能全部索引/)).toBeVisible();
    expect(mocks.post).toHaveBeenCalledWith("/api/share-links", { fileEntryId: folder.entryId, quick: true, requestId: expect.any(String) }, undefined);
  });

  it("hides sharing without permission, for a mixed selection or for an unreadable file", () => {
    const { unmount } = renderFileList({ files: [imageFile, docFile], folders: [folder], canShare: false });
    fireEvent.click(checkbox("cover.jpg"));
    expect(within(screen.getByRole("region", { name: "文件批量操作" })).queryByRole("button", { name: "分享" })).not.toBeInTheDocument();
    unmount();

    const withFolder = renderFileList({ files: [imageFile], folders: [folder], canShare: true });
    fireEvent.click(checkbox("cover.jpg"));
    expect(within(screen.getByRole("region", { name: "文件批量操作" })).getByRole("button", { name: "分享" })).toBeInTheDocument();
    // A temporary folder link requires its own confirmation.
    fireEvent.click(checkbox("photos"));
    expect(within(screen.getByRole("region", { name: "文件批量操作" })).queryByRole("button", { name: "分享" })).not.toBeInTheDocument();
    withFolder.unmount();

    renderFileList({ files: [imageFile, { ...docFile, capabilities: { canRead: false, canWrite: false, canDelete: true } }], folders: [], canShare: true, canDelete: true });
    fireEvent.click(checkbox("cover.jpg"));
    fireEvent.click(checkbox("report.pdf"));
    expect(within(screen.getByRole("region", { name: "文件批量操作" })).queryByRole("button", { name: "分享" })).not.toBeInTheDocument();
  });

  it("[r8 D1] offers batch compress blocked, with the reason a press tells, for writable SFTP selections (the API is LOCAL-only)", () => {
    // The action used to be missing without a word on any other node; then greyed with the reason only on hover.
    renderFileList({ files: [{ ...sftpDirectFile, capabilities: { canRead: true, canWrite: true, canDelete: true } }], canDelete: true });
    fireEvent.click(checkbox("movie.mp4"));
    const bar = screen.getByRole("region", { name: "文件批量操作" });
    expect(within(bar).getByRole("button", { name: "移动到…" })).toBeInTheDocument();
    const compress = within(bar).getByRole("button", { name: "压缩" });
    expect(compress).not.toBeDisabled();
    expect(compress).toHaveAttribute("aria-disabled", "true");
    expect(compress).toHaveAttribute("title", expect.stringContaining("只有本地存储节点"));
    fireEvent.click(compress);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "删除" })).toBeInTheDocument();
  });

  it("creates a tar.gz archive from the selected files", async () => {
    const onRefresh = vi.fn();
    renderFileList({ files: [imageFile, docFile], onRefresh });
    fireEvent.click(checkbox("cover.jpg"));
    fireEvent.click(checkbox("report.pdf"));
    fireEvent.click(screen.getByRole("button", { name: "压缩" }));
    // The name is asked for: a dated proposal, which can be changed.
    const dialog = screen.getByRole("dialog", { name: "创建压缩包" });
    const name = within(dialog).getByLabelText("压缩包名称");
    expect((name as HTMLInputElement).value).toMatch(/^archive-\d{8}-\d{6}\.tar\.gz$/);
    fireEvent.change(name, { target: { value: "a/b" } });
    expect(within(dialog).getByRole("button", { name: "创建压缩包" })).toBeDisabled();
    expect(mocks.post).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: "photos-backup" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建压缩包" }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post).toHaveBeenCalledWith("/api/files/compress", expect.any(Object), { signal: expect.any(AbortSignal) });
    const body = mocks.post.mock.calls[0]![1];
    expect(body).toMatchObject({ storageNodeId: "node_1", relativePaths: ["photos/cover.jpg", "photos/report.pdf"], targetDir: "" });
    expect(body.outputName).toBe("photos-backup");
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("已选 2 项")).not.toBeInTheDocument();
  });

  it("writes the archive next to the files in the all-locations view, not under its virtual path", async () => {
    // "本机存储__node_1/photos" is the browsing path of all locations; sent
    // as the target, the server created that folder on the node.
    renderFileList({ files: [imageFile, docFile], nodeIdFilter: "", currentPath: "本机存储__node_1/photos" });
    fireEvent.click(checkbox("cover.jpg"));
    fireEvent.click(checkbox("report.pdf"));
    fireEvent.click(screen.getByRole("button", { name: "压缩" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "创建压缩包" })).getByRole("button", { name: "创建压缩包" }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    const body = mocks.post.mock.calls[0]![1];
    expect(body.targetDir).toBeUndefined();
    expect(body.relativePaths).toEqual(["photos/cover.jpg", "photos/report.pdf"]);
  });

  it.each(["delete", "move"] as const)("keeps the selection when a background %s cannot be queued", async (action) => {
    mocks.get.mockResolvedValue({ folders: [{ name: "archive", path: "archive", relativePath: "archive", fileCount: 0, folderCount: 0, sourceKeys: ["node_1"], sourceValues: ["本机存储"] }], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } });
    mocks.post.mockRejectedValue(new Error("任务创建失败"));
    const onRefresh = vi.fn();
    renderFileList({ files: [imageFile, archiveFile], folders: [], onRefresh });
    fireEvent.click(checkbox("cover.jpg"));
    fireEvent.click(checkbox("archive.zip"));
    const bar = screen.getByRole("region", { name: "文件批量操作" });
    if (action === "delete") {
      fireEvent.click(within(bar).getByRole("button", { name: "删除" }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
      });
    } else {
      fireEvent.click(within(bar).getByRole("button", { name: "移动到…" }));
      const dialog = screen.getByRole("dialog", { name: "移动到" });
      fireEvent.click(await within(dialog).findByRole("button", { name: "archive" }));
      const confirm = within(dialog).getByRole("button", { name: "移动到此处" });
      await waitFor(() => expect(confirm).toBeEnabled());
      await act(async () => {
        fireEvent.click(confirm);
      });
    }
    const operation = mocks.post.mock.calls.find(([url]) => url === "/api/files/operations")!;
    expect(operation[1]).toMatchObject({ action, fileEntryIds: ["file_1", "file_2"], requestId: expect.any(String) });
    expect(await screen.findByText("任务创建失败")).toBeInTheDocument();
    expect(checkbox("cover.jpg")).toBeChecked();
    expect(checkbox("archive.zip")).toBeChecked();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("copies a read-only source to the one writable drive without offering to move it", async () => {
    mocks.get.mockImplementation(async (url: string) => url === "/api/files/destinations"
      ? { nodes: [{ id: "dest", remainingBytes: null }] }
      : { folders: [], files: [] });
    const source = { ...imageFile, capabilities: { canRead: true, canWrite: false, canDelete: false } };
    render(<FileListClient files={[source]} folders={[]} canEditLocalFiles canDelete={false} currentPath="" searchQuery=""
      nodes={[{ id: source.storageNodeId, name: "Read only", driver: "SFTP", canWrite: false },
        { id: "dest", name: "Writable", driver: "AGENT", canWrite: true }]} />);
    const menu = within(await openMore(source.name));
    expect(menu.queryByRole("menuitem", { name: "移动到…" })).toBeNull();
    expect(menu.getByRole("menuitem", { name: "复制到…" })).toBeEnabled();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(checkbox(source.name));
    const bar = within(screen.getByRole("region", { name: "文件批量操作" }));
    expect(bar.queryByRole("button", { name: "移动到…" })).toBeNull();
    fireEvent.click(bar.getByRole("button", { name: "复制到…" }));
    const dialog = within(screen.getByRole("dialog", { name: "复制到" }));
    expect(dialog.queryByRole("button", { name: /Read only/ })).toBeNull();
    fireEvent.click(await dialog.findByRole("button", { name: /Writable/ }));
    const confirm = dialog.getByRole("button", { name: "复制到此处" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => { fireEvent.click(confirm); });
    expect(mocks.post.mock.calls.find(([url]) => url === "/api/files/operations")?.[1]).toMatchObject({
      action: "copy", targetNodeId: "dest", fileEntryIds: [source.id], targetDir: ".",
    });
  });

  it("drops the selection bar when the selection scope changes", () => {
    const props = { folders: [], canEditLocalFiles: true, canDelete: true, currentPath: "photos", searchQuery: "", onFolderClick: vi.fn(), onRefresh: vi.fn() };
    const { rerender } = render(<FileListClient {...props} files={[imageFile]} selectionScopeSeed={"epoch0\u0000photos\u0000"} />);
    fireEvent.click(checkbox("cover.jpg"));
    expect(screen.getByRole("region", { name: "文件批量操作" })).toBeInTheDocument();
    rerender(<FileListClient {...props} files={[docFile]} selectionScopeSeed={"epoch1\u0000photos\u0000"} />);
    expect(screen.queryByRole("region", { name: "文件批量操作" })).not.toBeInTheDocument();
  });
});
