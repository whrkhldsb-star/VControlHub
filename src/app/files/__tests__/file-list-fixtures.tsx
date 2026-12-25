import React from "react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { fireEvent, screen } from "@testing-library/react";
import { vi, beforeEach, afterEach } from "vitest";

import { FileListClient, type FileProp, type FolderProp } from "../file-list-client";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  get: vi.fn(), post: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }) }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: mocks.get, post: mocks.post, patch: vi.fn(async () => ({})) } }));

const folder: FolderProp = {
  name: "photos",
  displayName: "photos",
  path: "photos",
  entryId: "dir_1",
  storageNodeId: "node_1",
  relativePath: "photos",
  fileCount: 2,
  folderCount: 1,
  sourceKeys: ["node_1"],
  sourceValues: ["本机存储"],
};

const imageFile: FileProp = {
  id: "file_1",
  name: "cover.jpg",
  entryType: "FILE",
  mimeType: "image/jpeg",
  relativePath: "photos/cover.jpg",
  sizeBytes: 10 * 1024,
  sizeLabel: "10 KB",
  previewable: true,
  directAccessMode: "managed-download",
  directAccessHref: "/api/storage/local?path=photos%2Fcover.jpg",
  directAccessDescription: "受控下载",
  storageNodeId: "node_1",
  storageNodeName: "本机存储",
  storageNodeDriver: "LOCAL",
  updatedAt: "2026-05-04T00:00:00.000Z",
};
const secondImage: FileProp = { ...imageFile, id: "file_img2", name: "beach.png", mimeType: "image/png", relativePath: "photos/beach.png" };
const archiveFile: FileProp = {
  ...imageFile,
  id: "file_2",
  name: "archive.zip",
  mimeType: "application/zip",
  relativePath: "photos/archive.zip",
  sizeBytes: 2 * 1024 * 1024,
  sizeLabel: "2 MB",
  directAccessHref: "/api/storage/local?path=photos%2Farchive.zip",
  updatedAt: "2026-05-05T00:00:00.000Z",
};
const sftpDirectFile: FileProp = {
  ...imageFile,
  id: "file_sftp_direct",
  name: "movie.mp4",
  mimeType: "video/mp4",
  relativePath: "media/movie.mp4",
  directAccessMode: "direct-url",
  directAccessHref: "https://cdn.example.com/media/movie.mp4?signature=abc",
  directAccessDescription: "目标服务器直连",
  storageNodeId: "node_sftp",
  storageNodeName: "远端媒体库",
  storageNodeDriver: "SFTP",
};
const officeFile: FileProp = {
  ...imageFile,
  id: "file_office",
  name: "report.docx",
  mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  relativePath: "photos/report.docx",
  directAccessHref: "/api/storage/local?path=photos%2Freport.docx",
  updatedAt: "2026-05-07T00:00:00.000Z",
};
const docFile: FileProp = {
  ...imageFile,
  id: "file_3",
  name: "report.pdf",
  mimeType: "application/pdf",
  relativePath: "photos/report.pdf",
  sizeBytes: 512,
  sizeLabel: "512 B",
  directAccessHref: "/api/storage/local?path=photos%2Freport.pdf",
  updatedAt: "2026-05-06T00:00:00.000Z",
};
const binaryFile: FileProp = { ...imageFile, id: "file_bin", name: "dump.bin", mimeType: "application/octet-stream", relativePath: "photos/dump.bin", previewable: false };
const directoryFile: FileProp = { ...imageFile, id: "dir_duplicate", name: "photos", entryType: "DIRECTORY", mimeType: null, relativePath: "photos", previewable: false, sizeLabel: "-" };
const directoryMimeFile: FileProp = { ...directoryFile, id: "dir_mime_duplicate", entryType: "FILE", mimeType: "inode/directory" };

type Props = React.ComponentProps<typeof FileListClient>;
function renderFileList(overrides: Partial<Props> = {}) {
  return render(
    <FileListClient
      folders={overrides.folders ?? [folder]}
      files={overrides.files ?? [imageFile]}
      canEditLocalFiles={overrides.canEditLocalFiles ?? true}
      canDelete={overrides.canDelete ?? true}
      canShare={overrides.canShare ?? false}
      currentPath={overrides.currentPath ?? ""}
      searchQuery={overrides.searchQuery ?? ""}
      nodeIdFilter={overrides.nodeIdFilter ?? "node_1"}
      showSource={overrides.showSource}
      selectionScopeSeed={overrides.selectionScopeSeed ?? `${overrides.currentPath ?? ""}\u0000${overrides.searchQuery ?? ""}`}
      selectionPage={overrides.selectionPage}
      onFolderClick={overrides.onFolderClick ?? vi.fn()}
      onRefresh={overrides.onRefresh ?? vi.fn()}
    />,
  );
}

const checkbox = (name: string) => screen.getByRole("checkbox", { name: `选择 ${name}` });
const row = (container: HTMLElement, id: string) => container.querySelector<HTMLElement>(`[data-file-entry-id="${id}"]`)!;

async function openMore(name: string) {
  fireEvent.click(screen.getByRole("button", { name: `更多操作 ${name}` }));
  return screen.findByRole("menu", { name: `更多操作 ${name}` });
}

/** Capture the anchor `triggerDownload` creates and clicks. */
function captureDownloads() {
  const clicked: HTMLAnchorElement[] = [];
  const spy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this);
  });
  return { clicked, restore: () => spy.mockRestore() };
}

beforeEach(() => {
  window.localStorage.clear();
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.post.mockResolvedValue({ message: "已创建压缩包 /photos/selected.tar.gz", relativePath: "photos/selected.tar.gz" });
});
afterEach(() => vi.restoreAllMocks());

export {
  mocks,
  folder,
  imageFile,
  secondImage,
  archiveFile,
  sftpDirectFile,
  officeFile,
  docFile,
  binaryFile,
  directoryFile,
  directoryMimeFile,
  renderFileList,
  checkbox,
  row,
  openMore,
  captureDownloads,
};
