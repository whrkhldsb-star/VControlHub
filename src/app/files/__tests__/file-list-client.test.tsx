import {
  mocks,
  folder,
  imageFile,
  archiveFile,
  sftpDirectFile,
  officeFile,
  docFile,
  directoryFile,
  directoryMimeFile,
  renderFileList,
  checkbox,
  row,
  openMore,
  captureDownloads,
} from "./file-list-fixtures";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ViewToggle } from "../drive-toolbar";
import { FileListClient } from "../file-list-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

describe("FileListClient", () => {
  it.each(["list", "grid"])("toggles only the selected file from the enlarged checkbox area in %s view", (mode) => {
    window.localStorage.setItem("app-file-view-mode", mode);
    renderFileList({ folders: [], files: [imageFile, archiveFile] });
    fireEvent.click(checkbox("archive.zip"));
    const target = checkbox("cover.jpg").closest("label")!;
    fireEvent.click(target);
    expect(checkbox("cover.jpg")).toBeChecked();
    expect(checkbox("archive.zip")).toBeChecked();
    fireEvent.click(target);
    expect(checkbox("cover.jpg")).not.toBeChecked();
    expect(checkbox("archive.zip")).toBeChecked();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lets a share-only reader select multiple files without offering moves or deletion", () => {
    renderFileList({ canEditLocalFiles: false, canDelete: false, canShare: true, folders: [], files: [imageFile, archiveFile] });
    fireEvent.click(checkbox("cover.jpg"));
    fireEvent.click(checkbox("archive.zip"));
    expect(screen.getByRole("button", { name: "分享" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /^(移动|删除)$/ })).toBeNull();
  });

  it("shows server thumbnails for image files and never for folders", () => {
    window.localStorage.setItem("app-file-view-mode", "grid");
    const { container } = renderFileList();
    expect(screen.getAllByTestId("folder-card")).toHaveLength(1);
    const thumbnails = container.querySelectorAll('[data-testid="file-thumbnail"]');
    expect(thumbnails).toHaveLength(1);
    expect(thumbnails[0]).toHaveAttribute("src", "/api/files/file_1/thumbnail?v=2026-05-04T00%3A00%3A00.000Z");
    expect(screen.getAllByTestId("folder-card")[0]!.querySelector('[data-testid="file-thumbnail"]')).toBeNull();
  });

  it("falls back to the type icon when a thumbnail cannot load", () => {
    const { container } = renderFileList({ folders: [] });
    const thumbnail = container.querySelector('[data-testid="file-thumbnail"]')!;
    fireEvent.error(thumbnail);
    expect(container.querySelector('[data-testid="file-thumbnail"]')).toBeNull();
    expect(container.querySelector('svg[data-file-kind="image"]')).not.toBeNull();
  });

  it.each(["list", "grid"])("keeps the %s select-all checkbox scoped to this page", (mode) => {
    window.localStorage.setItem("app-file-view-mode", mode);
    const props = { folders: [], canEditLocalFiles: true, canDelete: true, currentPath: "photos", searchQuery: "", selectionScopeSeed: "same-folder" };
    const { rerender } = render(<FileListClient {...props} files={[imageFile]} selectionPage={1} />);
    const selectPage = () => screen.getByRole("checkbox", { name: "全选本页" });
    fireEvent.click(selectPage().closest("label")!);
    expect(checkbox("cover.jpg")).toBeChecked();
    expect(selectPage()).toBeChecked();
    rerender(<FileListClient {...props} files={[archiveFile, docFile]} selectionPage={2} />);
    expect(screen.getByText("已选 1 项")).toBeInTheDocument();
    expect(selectPage()).not.toBeChecked();
    expect(selectPage()).not.toBePartiallyChecked();
    fireEvent.click(checkbox("archive.zip"));
    expect(selectPage()).toBePartiallyChecked();
    fireEvent.click(selectPage().closest("label")!);
    expect(selectPage()).toBeChecked();
    expect(screen.getByText("已选 3 项")).toBeInTheDocument();
    fireEvent.click(selectPage());
    expect(screen.getByText("已选 1 项")).toBeInTheDocument();
    expect(selectPage()).not.toBePartiallyChecked();
    rerender(<FileListClient {...props} files={[imageFile]} selectionPage={1} />);
    expect(checkbox("cover.jpg")).toBeChecked();
  });

  it("keeps grid selection unavailable to readers without batch actions", () => {
    window.localStorage.setItem("app-file-view-mode", "grid");
    renderFileList({ canEditLocalFiles: false, canDelete: false, canShare: false });
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("selects a row on click, adds with Ctrl and extends with Shift", () => {
    // Name order: archive.zip, cover.jpg, report.pdf.
    const { container } = renderFileList({ folders: [], files: [imageFile, archiveFile, docFile] });
    fireEvent.click(row(container, "file_2"));
    expect(screen.getByText("已选 1 项")).toBeInTheDocument();
    fireEvent.click(row(container, "file_3"), { shiftKey: true });
    expect(screen.getByText("已选 3 项")).toBeInTheDocument();
    fireEvent.click(row(container, "file_1"), { ctrlKey: true });
    expect(checkbox("cover.jpg")).not.toBeChecked();
    expect(screen.getByText("已选 2 项")).toBeInTheDocument();
    fireEvent.click(row(container, "file_1"));
    expect(screen.getByText("已选 1 项")).toBeInTheDocument();
    expect(checkbox("cover.jpg")).toBeChecked();
  });

  it.each(["list", "grid"])("rejects virtual folder drop targets in %s view", (mode) => {
    window.localStorage.setItem("app-file-view-mode", mode);
    const { container } = renderFileList({ folders: [{ ...folder, entryId: undefined }] });
    expect(container.querySelector("[data-file-drop-path]")).toBeNull();
  });

  it("asks before moving a file dragged onto a folder", async () => {
    const { container } = renderFileList();
    const source = container.querySelector('[data-file-entry-id="file_1"][draggable="true"]')!;
    const target = container.querySelector('[data-file-drop-path="photos"]')!;
    const data = new Map<string, string>();
    const transfer = { types: ["application/x-vcontrolhub-files"], setData: (key: string, value: string) => data.set(key, value), getData: (key: string) => data.get(key) ?? "" };
    fireEvent.dragStart(source, { dataTransfer: transfer });
    expect(JSON.parse(data.get("application/x-vcontrolhub-files")!)).toEqual({ ids: ["file_1"], nodeIds: ["node_1"] });
    fireEvent.drop(target, { dataTransfer: transfer });
    expect(await screen.findByRole("dialog")).toHaveTextContent("photos");
    expect(mocks.post).not.toHaveBeenCalledWith("/api/files/operations", expect.anything());
  });

  it("says the move failed when the request fails with an error that carries no message", async () => {
    const { container } = renderFileList();
    const data = new Map<string, string>();
    const transfer = { types: ["application/x-vcontrolhub-files"], setData: (key: string, value: string) => data.set(key, value), getData: (key: string) => data.get(key) ?? "" };
    fireEvent.dragStart(container.querySelector('[data-file-entry-id="file_1"][draggable="true"]')!, { dataTransfer: transfer });
    fireEvent.drop(container.querySelector('[data-file-drop-path="photos"]')!, { dataTransfer: transfer });
    mocks.post.mockRejectedValueOnce(new Error(""));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "移动到此处" }));
    expect(await screen.findByText("请求失败")).toBeInTheDocument();
    expect(mocks.post).toHaveBeenCalledWith("/api/files/operations", expect.objectContaining({ action: "move", targetDir: "photos" }));
  });

  it("moves into the folder's path on its node, not the all-locations browsing path", async () => {
    // Search results across all nodes are grouped under "Node__id/…"; the
    // move used that path and created the virtual group as a real folder.
    const { container } = renderFileList({ folders: [{ ...folder, path: "本机存储__node_1/photos" }] });
    expect(container.querySelector('[data-file-drop-path="photos"]')).not.toBeNull();
    expect(container.querySelector('[data-file-drop-path="本机存储__node_1/photos"]')).toBeNull();
  });

  it("keeps all entries selected when Ctrl+A is pressed twice inside the list", () => {
    const { container } = renderFileList();
    const list = container.querySelector("[data-file-list]")!;
    fireEvent.keyDown(list, { key: "a", ctrlKey: true });
    expect(checkbox("cover.jpg")).toBeChecked();
    fireEvent.keyDown(list, { key: "a", ctrlKey: true });
    expect(checkbox("cover.jpg")).toBeChecked();
    fireEvent.keyDown(list, { key: "Escape" });
    expect(checkbox("cover.jpg")).not.toBeChecked();
  });

  it("does not intercept page selection or selection inside a modal", () => {
    const { container } = renderFileList();
    fireEvent.keyDown(document.body, { key: "a", ctrlKey: true });
    expect(checkbox("cover.jpg")).not.toBeChecked();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    try {
      fireEvent.keyDown(container.querySelector("[data-file-list]")!, { key: "a", ctrlKey: true });
      expect(checkbox("cover.jpg")).not.toBeChecked();
    } finally {
      dialog.remove();
    }
  });

  it("opens delete for the selection with Delete and rename with F2", async () => {
    const { container } = renderFileList({ folders: [] });
    fireEvent.click(row(container, "file_1"));
    const list = container.querySelector("[data-file-list]")!;
    fireEvent.keyDown(list, { key: "F2" });
    expect(screen.getByRole("dialog", { name: "重命名" })).toBeVisible();
    fireEvent.click(within(screen.getByRole("dialog", { name: "重命名" })).getByRole("button", { name: "取消" }));
    fireEvent.keyDown(list, { key: "Delete" });
    expect(await screen.findByText("确认删除 cover.jpg？")).toBeVisible();
  });

  it("renders folder entries only once when directory entries also arrive in the files payload", () => {
    window.localStorage.setItem("app-file-view-mode", "grid");
    renderFileList({ files: [directoryFile, directoryMimeFile, imageFile] });
    expect(screen.getAllByTestId("folder-card")).toHaveLength(1);
    expect(screen.queryByText("-")).not.toBeInTheDocument();
    expect(screen.getByText("cover.jpg")).toBeInTheDocument();
  });

  it("selects displayed folders and files without duplicating hidden directory payload entries", () => {
    renderFileList({ files: [directoryFile, directoryMimeFile, imageFile] });
    fireEvent.click(screen.getByRole("checkbox", { name: "全选本页" }));
    expect(screen.getByText("已选 2 项")).toBeInTheDocument();
    expect(checkbox("cover.jpg")).toBeChecked();
  });

  it("follows the persisted view switch", () => {
    render(<><ViewToggle /><FileListClient folders={[folder]} files={[imageFile]} canEditLocalFiles canDelete currentPath="" searchQuery="" /></>);
    expect(screen.queryByTestId("folder-card")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "图标视图" }));
    expect(window.localStorage.getItem("app-file-view-mode")).toBe("grid");
    expect(screen.getByRole("button", { name: "图标视图" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("folder-card")).toBeInTheDocument();
  });

  it("treats the retired details view as the list", () => {
    window.localStorage.setItem("app-file-view-mode", "details");
    renderFileList();
    expect(screen.getByTestId("file-table")).toBeInTheDocument();
  });

  it("labels the columns it shows and adds the source only for mixed listings", () => {
    const { unmount } = renderFileList();
    for (const label of ["名称", "修改时间", "大小"]) expect(screen.getByRole("button", { name: `按 ${label} 排序` })).toBeInTheDocument();
    // Sort headings and a row's name are thumb-high on a phone or a touch screen; a desktop keeps its lines.
    expect(screen.getByRole("button", { name: "按 名称 排序" })).toHaveClass("max-lg:min-h-11", "any-pointer-coarse:min-h-11");
    expect(screen.getByRole("link", { name: "photos" })).toHaveClass("max-lg:py-3", "max-lg:-my-3", "any-pointer-coarse:py-3", "any-pointer-coarse:-my-3");
    expect(screen.queryByRole("button", { name: "按 来源 排序" })).not.toBeInTheDocument();
    expect(screen.queryByText("类型")).not.toBeInTheDocument();
    expect(screen.queryByText("image/jpeg")).not.toBeInTheDocument();
    unmount();
    render(<FileListClient folders={[{ ...folder, sourceValues: ["本机存储 (LOCAL)"] }]} files={[]} canEditLocalFiles canDelete currentPath="" searchQuery="photos" showSource
      nodes={[{ id: "node_1", name: "本机存储", driver: "LOCAL" }]} onFolderClick={vi.fn()} />);
    expect(screen.getByRole("button", { name: "按 来源 排序" })).toBeInTheDocument();
    // A search hit names its node, not the listing's "name (DRIVER)" key.
    expect(screen.getByTitle("本机存储")).toBeInTheDocument();
    expect(screen.queryByText("本机存储 (LOCAL)")).not.toBeInTheDocument();
  });

  it("does not claim an item count for folders the index may not know", () => {
    renderFileList({ files: [] });
    expect(screen.queryByText(/3 项/)).not.toBeInTheDocument();
  });

  it("downloads through a plain anchor so API routes are never prefetched", () => {
    const downloads = captureDownloads();
    renderFileList({ folders: [] });
    fireEvent.click(screen.getByRole("button", { name: "下载 cover.jpg" }));
    expect(downloads.clicked).toHaveLength(1);
    expect(downloads.clicked[0]!.getAttribute("href")).toBe("/api/storage/local?path=photos%2Fcover.jpg&nodeId=node_1&download=1");
    expect(downloads.clicked[0]!.hasAttribute("download")).toBe(true);
    expect(downloads.clicked[0]!.isConnected).toBe(false);
    downloads.restore();
  });

  it("sorts by numeric file size instead of formatted labels", () => {
    const { container } = renderFileList({ files: [imageFile, archiveFile, docFile], folders: [] });
    fireEvent.click(screen.getByRole("button", { name: "按 大小 排序" }));
    const names = Array.from(container.querySelectorAll("[data-file-kind=file]")).map((node) => node.getAttribute("data-file-entry-id"));
    expect(names).toEqual(["file_3", "file_1", "file_2"]);
    expect(screen.getByRole("button", { name: "按 大小 排序" })).toHaveAttribute("data-sort-direction", "asc");
  });

  it("clears the selection when the folder or search changes while keeping the sort", () => {
    const props = { folders: [], canEditLocalFiles: true, canDelete: true, onFolderClick: vi.fn(), onRefresh: vi.fn() };
    const { rerender } = render(<FileListClient {...props} files={[imageFile, archiveFile, docFile]} currentPath="photos" searchQuery="" selectionScopeSeed={"photos\u0000"} />);
    fireEvent.click(screen.getByRole("button", { name: "按 大小 排序" }));
    fireEvent.click(checkbox("cover.jpg"));
    expect(screen.getByText("已选 1 项")).toBeInTheDocument();
    rerender(<FileListClient {...props} files={[docFile]} currentPath="docs" searchQuery="report" selectionScopeSeed={"docs\u0000report"} />);
    expect(screen.queryByText(/已选/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "按 大小 排序" })).toHaveAttribute("data-sort-direction", "asc");
    expect(screen.getByRole("link", { name: "report.pdf" })).toBeInTheDocument();
  });

  it.each(["list", "grid"])("shows the folder of each search hit in %s view", (mode) => {
    window.localStorage.setItem("app-file-view-mode", mode);
    renderFileList({ folders: [], files: [docFile], searchQuery: "report" });
    expect(screen.getByText("/photos")).toBeInTheDocument();
  });

  it.each(["list", "grid"])("identifies the node and parent of same-name results in %s view", (mode) => {
    window.localStorage.setItem("app-file-view-mode", mode);
    const { container } = renderFileList({
      files: [imageFile, { ...imageFile, id: "other", storageNodeId: "node_2", storageNodeName: "远端媒体库" }],
      folders: [{ ...folder, path: "local__node_1/albums/photos", relativePath: "albums/photos" }],
      searchQuery: "photo", showSource: true, nodeIdFilter: "",
    });
    expect(within(row(container, imageFile.id)).getByTitle("本机存储 · /photos")).toHaveTextContent("本机存储 · /photos");
    expect(within(row(container, "other")).getByTitle("远端媒体库 · /photos")).toHaveTextContent("远端媒体库 · /photos");
    expect(within(row(container, "dir_1")).getByTitle("本机存储 · /albums")).toHaveTextContent("本机存储 · /albums");
  });

  it("offers one same-origin download for direct-access SFTP files", async () => {
    const downloads = captureDownloads();
    renderFileList({ files: [sftpDirectFile], folders: [] });
    expect(screen.queryByText("直连")).not.toBeInTheDocument();
    const menu = await openMore("movie.mp4");
    expect(within(menu).getAllByRole("menuitem", { name: /下载/ })).toHaveLength(1);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "下载" }));
    expect(downloads.clicked[0]!.getAttribute("href")).toBe("/api/storage/sftp-download?nodeId=node_sftp&path=media%2Fmovie.mp4&download=1");
    downloads.restore();
  });

  it("says what opening Office files and archives does", async () => {
    renderFileList({ files: [officeFile, archiveFile], folders: [] });
    let menu = await openMore("report.docx");
    expect(within(menu).getByRole("menuitem", { name: /预览/ })).toHaveTextContent("Office 文件暂不做公网在线渲染，将打开下载提示页");
    fireEvent.keyDown(document, { key: "Escape" });
    menu = await openMore("archive.zip");
    expect(within(menu).getByRole("menuitem", { name: /预览/ })).toHaveTextContent("查看压缩包内容，可在受控流程中在线解压");
    expect(screen.getByRole("link", { name: "report.docx" })).toHaveAttribute("href", expect.stringContaining("/files/preview?"));
  });
});
