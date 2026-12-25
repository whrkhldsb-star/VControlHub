import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api, apiRequest } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { TextPreviewClient } from "../text-preview-client";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, apiRequest: vi.fn() }));

const mine = { content: "alpha\nbeta\n", byteSize: 11, updatedAt: "2026-06-08T01:02:03.000Z", lastModifiedMs: 1 };
const theirs = { content: "alpha\ntheirs\n", byteSize: 13, updatedAt: "2026-06-08T01:05:00.000Z", lastModifiedMs: 2 };

async function editAndSave() {
  const actor = userEvent.setup();
  render(<TextPreviewClient href="/download/readme.txt" name="readme.txt" fileEntryId="file_1" editable nodeId="node_1" relativePath="docs/readme.txt" />);
  await screen.findByText("可在线编辑 · 保存前可确认差异");
  await actor.click(screen.getByRole("button", { name: "编辑" }));
  fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), { target: { value: "alpha\nmine\n" } });
  await actor.click(screen.getByRole("button", { name: "预览并保存" }));
  await actor.click(screen.getByRole("button", { name: "确认保存" }));
  return { actor, dialog: await screen.findByRole("dialog", { name: "文件在你编辑时已被别人保存" }) };
}

describe("a save refused because somebody else saved in between", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset().mockResolvedValueOnce({ draft: mine });
    vi.mocked(api.post).mockReset();
    vi.mocked(api.put).mockReset().mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "文件已被其他操作更新，请重新加载后再保存" }));
    vi.mocked(apiRequest).mockReset();
  });

  it("[P3-16] keeps the typed text and shows how it differs from the version saved now", async () => {
    const { actor, dialog } = await editAndSave();
    // The dialog says what can be done; the server's "reload, then save" would lose the text.
    expect(dialog).not.toHaveTextContent("请重新加载后再保存");
    expect(screen.queryByRole("dialog", { name: "保存前差异预览" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "在线编辑文件内容" })).toHaveValue("alpha\nmine\n");

    vi.mocked(api.get).mockResolvedValueOnce({ draft: theirs });
    await actor.click(within(dialog).getByRole("button", { name: "查看差异" }));
    expect(await within(dialog).findByText("- theirs")).toBeInTheDocument();
    expect(within(dialog).getByText("+ mine")).toBeInTheDocument();
    // Comparing reads the file; it does not replace what is in the editor.
    expect(screen.getByRole("textbox", { name: "在线编辑文件内容" })).toHaveValue("alpha\nmine\n");
  });

  it("saves the typed text over the other version only once its difference was shown, and against that version", async () => {
    const { actor, dialog } = await editAndSave();
    expect(within(dialog).queryByRole("button", { name: "用我的内容覆盖" })).not.toBeInTheDocument();
    vi.mocked(api.get).mockResolvedValueOnce({ draft: theirs });
    await actor.click(within(dialog).getByRole("button", { name: "查看差异" }));
    // A third save in between is a new conflict, not an overwrite nobody saw.
    vi.mocked(api.put).mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "文件已被其他操作更新，请重新加载后再保存" }));
    await actor.click(await within(dialog).findByRole("button", { name: "用我的内容覆盖" }));

    const again = await screen.findByRole("dialog", { name: "文件在你编辑时已被别人保存" });
    expect(api.put).toHaveBeenLastCalledWith("/api/files/editable/file_1", {
      content: "alpha\nmine\n", expectedUpdatedAt: theirs.updatedAt, expectedLastModifiedMs: theirs.lastModifiedMs,
    });
    expect(within(again).queryByRole("button", { name: "用我的内容覆盖" })).not.toBeInTheDocument();
    vi.mocked(api.get).mockResolvedValueOnce({ draft: { ...theirs, updatedAt: "2026-06-08T01:07:00.000Z", lastModifiedMs: 5 } });
    await actor.click(within(again).getByRole("button", { name: "查看差异" }));
    vi.mocked(api.put).mockResolvedValueOnce({ success: true, file: { byteSize: 11, updatedAt: "2026-06-08T01:08:00.000Z", lastModifiedMs: 6 } });
    await actor.click(await within(again).findByRole("button", { name: "用我的内容覆盖" }));

    await waitFor(() => expect(screen.queryByRole("textbox", { name: "在线编辑文件内容" })).not.toBeInTheDocument());
    expect(api.put).toHaveBeenLastCalledWith("/api/files/editable/file_1", {
      content: "alpha\nmine\n", expectedUpdatedAt: "2026-06-08T01:07:00.000Z", expectedLastModifiedMs: 5,
    });
    expect(screen.queryByRole("dialog", { name: "文件在你编辑时已被别人保存" })).not.toBeInTheDocument();
  });

  it("[P3-16] saves the typed text beside the file under a new name, refusing to replace a file already there", async () => {
    const { actor, dialog } = await editAndSave();
    const name = within(dialog).getByRole("textbox", { name: "把你的内容另存为" });
    expect(name).toHaveValue("readme.txt.mine");
    vi.mocked(api.post).mockResolvedValueOnce({ success: true, relativePath: "docs/readme.txt.mine", size: 11 });

    await actor.click(within(dialog).getByRole("button", { name: "另存副本" }));

    expect(await within(dialog).findByText("已另存为 /docs/readme.txt.mine，原文件没有改动。")).toBeInTheDocument();
    const [url, body] = vi.mocked(api.post).mock.calls[0] as [string, FormData];
    expect(url).toBe("/api/storage/local");
    expect(body.get("storageNodeId")).toBe("node_1");
    expect(body.get("relativePath")).toBe("docs/readme.txt.mine");
    expect(body.get("ifExists")).toBe("fail");
    expect(await (body.get("file") as File).text()).toBe("alpha\nmine\n");
    expect(api.put).toHaveBeenCalledOnce();
  });

  it("[P3-16] refuses the file's own name for the copy without asking the server", async () => {
    const { actor, dialog } = await editAndSave();
    const name = within(dialog).getByRole("textbox", { name: "把你的内容另存为" });
    await actor.clear(name);
    await actor.type(name, "readme.txt");
    await actor.click(within(dialog).getByRole("button", { name: "另存副本" }));
    expect(await within(dialog).findByText("副本要用和原文件不同的名字")).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  async function loadAfterConflict() {
    const { actor, dialog } = await editAndSave();
    const read = Promise.withResolvers<unknown>();
    vi.mocked(api.get).mockReturnValueOnce(read.promise);
    await actor.click(within(dialog).getByRole("button", { name: "载入对方的版本" }));
    await actor.click(await screen.findByRole("button", { name: "丢掉并载入" }));
    return read;
  }

  it("prevents editing during a replacement read and recovers the draft if that read fails", async () => {
    const read = await loadAfterConflict();
    expect(screen.queryByRole("textbox", { name: "在线编辑文件内容" })).toBeNull();
    await act(async () => { read.reject(new Error("offline")); });
    expect(screen.getByRole("alert")).toHaveTextContent("offline");
    expect(screen.getByRole("textbox", { name: "在线编辑文件内容" })).toHaveValue("alpha\nmine\n");
    expect(screen.getByRole("button", { name: "预览并保存" })).toBeEnabled();
  });

  it("leaves editing when the replacement can only be read as a prefix", async () => {
    const read = await loadAfterConflict();
    vi.mocked(apiRequest).mockResolvedValueOnce(new Response("prefix"));
    await act(async () => { read.reject(new ApiError(413, { message: "too large" })); });
    expect(screen.queryByRole("textbox", { name: "在线编辑文件内容" })).toBeNull();
    expect(screen.getByText("prefix")).toBeVisible();
  });

  it("[P3-16] asks before loading the other version over the typed text, and loads it only when told to", async () => {
    const { actor, dialog } = await editAndSave();
    await actor.click(within(dialog).getByRole("button", { name: "载入对方的版本" }));
    const ask = await screen.findByRole("dialog", { name: "丢掉你的内容，载入对方的版本？" });
    await actor.click(within(ask).getByRole("button", { name: "返回编辑" }));
    expect(api.get).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox", { name: "在线编辑文件内容" })).toHaveValue("alpha\nmine\n");

    vi.mocked(api.get).mockResolvedValueOnce({ draft: theirs });
    await actor.click(within(dialog).getByRole("button", { name: "载入对方的版本" }));
    await actor.click(within(await screen.findByRole("dialog", { name: "丢掉你的内容，载入对方的版本？" })).getByRole("button", { name: "丢掉并载入" }));

    await waitFor(() => expect(screen.getByRole("textbox", { name: "在线编辑文件内容" })).toHaveValue("alpha\ntheirs\n"));
    expect(screen.queryByRole("dialog", { name: "文件在你编辑时已被别人保存" })).not.toBeInTheDocument();
    // The next save compares against the version just loaded.
    vi.mocked(api.put).mockResolvedValueOnce({ success: true, file: { byteSize: 12, updatedAt: "2026-06-08T01:06:00.000Z", lastModifiedMs: 3 } });
    fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), { target: { value: "alpha\nboth\n" } });
    await actor.click(screen.getByRole("button", { name: "预览并保存" }));
    await actor.click(screen.getByRole("button", { name: "确认保存" }));
    await waitFor(() => expect(api.put).toHaveBeenLastCalledWith("/api/files/editable/file_1", {
      content: "alpha\nboth\n", expectedUpdatedAt: theirs.updatedAt, expectedLastModifiedMs: theirs.lastModifiedMs,
    }));
  });
});
