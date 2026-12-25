import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

import { folderCrumbs, isPublishableImageName, StorageImagePicker } from "../storage-image-picker";

const file = (name: string, folder = "") => ({ id: name, name, entryType: "FILE", relativePath: folder ? `${folder}/${name}` : name, storageNodeId: "node" });

describe("StorageImagePicker", () => {
  afterEach(() => vi.restoreAllMocks());

  it("knows the image types publish-from-storage takes, and the crumbs of a path", () => {
    expect(isPublishableImageName("a.webp")).toBe(true);
    expect(isPublishableImageName("a.SVG")).toBe(false);
    expect(isPublishableImageName("notes.txt")).toBe(false);
    expect(folderCrumbs("a/b/c")).toEqual([{ name: "a", path: "a" }, { name: "b", path: "a/b" }, { name: "c", path: "a/b/c" }]);
  });

  it("walks the node's folders, offers the pictures it can publish, and reads later pages from the index", async () => {
    const user = userEvent.setup();
    const get = vi.spyOn(api, "get").mockImplementation(async (url) => {
      const params = new URL(String(url), "http://localhost").searchParams;
      if (params.get("path") === "photos") {
        const page = Number(params.get("page"));
        return { folders: [], files: [file(page === 1 ? "a.png" : "b.jpg", "photos")], pagination: { page, pageSize: 100, totalItems: 150, totalPages: 2 } };
      }
      return { folders: [{ name: "photos", path: "photos" }], files: [file("notes.txt"), file("logo.svg")], pagination: { page: 1, pageSize: 100, totalItems: 3, totalPages: 1 } };
    });
    const onPick = vi.fn();
    renderWithI18n(<StorageImagePicker nodeId="node" selectedPath="" onPick={onPick} />);

    await user.click(await screen.findByRole("button", { name: "photos" }));
    expect(screen.queryByText("notes.txt")).toBeNull();
    expect(screen.queryByText("logo.svg")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "a.png" }));
    expect(onPick).toHaveBeenCalledWith("photos/a.png", "a.png");

    await user.click(screen.getByRole("button", { name: "下一页" }));
    expect(await screen.findByRole("button", { name: "b.jpg" })).toBeInTheDocument();
    // A remote folder is listed from the node once, on its first page.
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      "/api/files/list?nodeId=node&page=1",
      "/api/files/list?nodeId=node&page=1&path=photos",
      "/api/files/list?nodeId=node&page=2&path=photos&sync=0",
    ]);
  });

  it("says why a folder could not be read, and reads it again on request", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "get").mockRejectedValueOnce(new Error("节点不可达")).mockResolvedValue({ folders: [{ name: "photos", path: "photos" }], files: [] });
    renderWithI18n(<StorageImagePicker nodeId="node" selectedPath="" onPick={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("节点不可达");
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "photos" })).toBeInTheDocument());
  });
});
