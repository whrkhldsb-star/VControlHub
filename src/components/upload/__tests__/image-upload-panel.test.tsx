import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

import { ImageUploadPanel } from "../image-upload-panel";

const picture = (name: string) => new File([name], name, { type: "image/png" });
const chooseFiles = (files: File[]) => fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files } });

describe("ImageUploadPanel", () => {
  beforeEach(() => {
    vi.spyOn(api, "get").mockImplementation(async (url) => {
      if (url === "/api/storage/nodes?operation=write") {
        return { nodes: [
          { id: "local", name: "相册盘", driver: "LOCAL" },
          { id: "dav", name: "网盘", driver: "WEBDAV" },
          { id: "agent", name: "办公室", driver: "AGENT" },
          { id: "sftp", name: "远端", driver: "SFTP", serverName: "web-1" },
        ] };
      }
      throw new Error(`unexpected request: ${String(url)}`);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("offers the nodes that keep a linked copy, and a directory only beside one", async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(api, "post").mockResolvedValue({});
    renderWithI18n(<ImageUploadPanel onUploaded={vi.fn()} />);

    const node = screen.getByLabelText("存储节点");
    await screen.findByRole("option", { name: "相册盘 · 本机存储" });
    expect(within(node).getAllByRole("option").map((option) => option.textContent)).toEqual(["默认图床存储", "相册盘 · 本机存储", "远端 · SFTP 远程存储 · web-1"]);
    // Nothing is chosen in advance: a picture stays in the image bed until a linked copy is asked for.
    expect(node).toHaveValue("");
    expect(screen.queryByLabelText("存储目录")).toBeNull();
    expect(screen.getByText(/图片只保存到图床。选择存储节点后/)).toBeInTheDocument();

    await user.selectOptions(node, "local");
    expect(screen.getByLabelText("存储目录")).toHaveValue("image-bed");
    expect(screen.queryByText(/图片只保存到图床。选择存储节点后/)).toBeNull();
    // Back to the default: the directory typed for the copy is neither shown nor sent.
    await user.selectOptions(node, "");
    expect(screen.queryByLabelText("存储目录")).toBeNull();
    await user.type(screen.getByLabelText("相册（可选）"), "  旅行  ");
    chooseFiles([picture("a.png")]);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const sent = post.mock.calls[0]![1] as FormData;
    expect(["storageNodeId", "relativePath", "album"].map((name) => sent.get(name))).toEqual([null, null, "旅行"]);
  });

  it("says why the nodes could not be read, and reads them again on request", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockRejectedValueOnce(new Error("缺少权限"));
    renderWithI18n(<ImageUploadPanel onUploaded={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("缺少权限");
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("option", { name: "相册盘 · 本机存储" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("takes pictures dropped on it", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue({});
    renderWithI18n(<ImageUploadPanel onUploaded={vi.fn()} />);
    fireEvent.drop(screen.getByRole("button", { name: /选择或拖入图片/ }), { dataTransfer: { files: [picture("dropped.png")] } });
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(((post.mock.calls[0]![1] as FormData).get("file") as File).name).toBe("dropped.png");
  });

  it("shows how each picture went, and tells the page once one came in", async () => {
    vi.spyOn(api, "post").mockImplementation(async (_url, body) => {
      if (((body as FormData).get("file") as File).name === "bad.png") throw new Error("图片解码失败");
      return {};
    });
    const onUploaded = vi.fn();
    renderWithI18n(<ImageUploadPanel onUploaded={onUploaded} />);

    chooseFiles([picture("ok.png"), picture("bad.png")]);
    const queue = await screen.findByRole("status", { name: "图片上传进度" });
    await waitFor(() => expect(queue).toHaveTextContent("上传完成：成功 1 张，失败 1 张"));
    expect(within(queue).getByText("ok.png").closest("li")).toHaveTextContent("完成");
    expect(within(queue).getByText("bad.png · 图片解码失败").closest("li")).toHaveTextContent("失败");
    expect(onUploaded).toHaveBeenCalledTimes(1);

    chooseFiles([picture("bad.png")]);
    await waitFor(() => expect(queue).toHaveTextContent("上传失败：1 张都未上传"));
    expect(onUploaded).toHaveBeenCalledTimes(1);
  });
});
