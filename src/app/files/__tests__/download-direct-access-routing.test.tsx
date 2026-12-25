import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { FileProp } from "../file-list-client";
import { captureDownloads, checkbox, openMore, renderFileList, sftpDirectFile } from "./file-list-fixtures";

const ISSUED = "/api/storage/direct-access?nodeId=node_sftp&path=media%2Fmovie.mp4&download=1";
const RELAYED = "/api/storage/sftp-download?nodeId=node_sftp&path=media%2Fmovie.mp4&download=1";

/** As the listing marks a file on a node whose policy is DIRECT or AUTO. */
const directFile: FileProp = {
  ...sftpDirectFile,
  directAccessHref: "/api/storage/direct-access?nodeId=node_sftp&path=media%2Fmovie.mp4",
};
/** The same file on a node whose policy is relay only. */
const relayFile: FileProp = {
  ...sftpDirectFile,
  directAccessMode: "managed-download",
  directAccessHref: "/api/storage/sftp-download?nodeId=node_sftp&path=media%2Fmovie.mp4",
};
/** An entry that still carries an address on another site; `sftpDirectFile` is one. */
const legacyFile = sftpDirectFile;

const cases = [
  ["the hub's issuing route on a direct-access node", directFile, ISSUED],
  ["the relay on a relay-only node", relayFile, RELAYED],
  ["the relay for an entry with a legacy external address", legacyFile, RELAYED],
] as const;

describe("the Download action follows the node's direct-access policy", () => {
  it.each(cases)("file list: the row, its menu and the selection bar request %s", async (_route, file, expected) => {
    const downloads = captureDownloads();
    renderFileList({ files: [file], folders: [] });

    fireEvent.click(screen.getByRole("button", { name: "下载 movie.mp4" }));
    fireEvent.click(within(await openMore("movie.mp4")).getByRole("menuitem", { name: "下载" }));
    fireEvent.click(checkbox("movie.mp4"));
    fireEvent.click(within(screen.getByRole("region", { name: "文件批量操作" })).getByRole("button", { name: "下载" }));

    expect(downloads.clicked.map((anchor) => anchor.getAttribute("href"))).toEqual([expected, expected, expected]);
    for (const anchor of downloads.clicked) expect(anchor.hasAttribute("download")).toBe(true);
    downloads.restore();
  });

  it.each(cases)("details drawer: the download link requests %s", async (_route, file, expected) => {
    renderFileList({ files: [file], folders: [] });

    fireEvent.click(within(await openMore("movie.mp4")).getByRole("menuitem", { name: "资料详情" }));
    const drawer = await screen.findByRole("dialog", { name: "movie.mp4" }, { timeout: 5_000 });

    expect(within(drawer).getByRole("link", { name: "下载文件" })).toHaveAttribute("href", expected);
    // The preview beside it is read through the hub whatever the node's policy.
    const preview = within(drawer).getByRole("link", { name: "预览 / 在线编辑" }).getAttribute("href") ?? "";
    expect(new URL(preview, "https://hub.test").searchParams.get("href")).toBe("/api/storage/sftp-download?nodeId=node_sftp&path=media%2Fmovie.mp4");
  });

  it.each(cases)("image viewer: the download button requests %s", async (_route, file, expected) => {
    const image: FileProp = {
      ...file,
      id: "file_sftp_image",
      name: "shot.png",
      mimeType: "image/png",
      relativePath: "media/shot.png",
      directAccessHref: file.directAccessHref?.replace("movie.mp4", "shot.png"),
    };
    const downloads = captureDownloads();
    renderFileList({ files: [image], folders: [] });

    fireEvent.click(screen.getByRole("link", { name: "shot.png" }));
    const viewer = screen.getByRole("dialog", { name: "shot.png" });
    fireEvent.click(within(viewer).getByRole("button", { name: "下载" }));

    expect(downloads.clicked.map((anchor) => anchor.getAttribute("href"))).toEqual([expected.replace("movie.mp4", "shot.png")]);
    // The picture on screen and the preview page keep coming from the hub relay.
    const relayedImage = "/api/storage/sftp-download?nodeId=node_sftp&path=media%2Fshot.png";
    expect(within(viewer).getByRole("img", { name: "shot.png" })).toHaveAttribute("src", relayedImage);
    const previewPage = within(viewer).getByRole("link", { name: "在预览页打开" }).getAttribute("href") ?? "";
    expect(new URL(previewPage, "https://hub.test").searchParams.get("href")).toBe(relayedImage);
    downloads.restore();
  });
});
