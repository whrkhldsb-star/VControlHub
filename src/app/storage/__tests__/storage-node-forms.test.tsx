import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ApiError } from "@/lib/http/api-client-error";

const mocks = vi.hoisted(() => ({ post: vi.fn(), patch: vi.fn(), refresh: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/http/api-client", async () => ({ api: mocks, ...await import("@/lib/http/api-client-error") }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/lib/auth/session-context", () => ({ useSessionGate: () => ({ currentTeamId: "customer" }) }));

import { StorageNodeCreateForm } from "../storage-node-create-form";
import { FileAgentPairing } from "../file-agent-pairing";
import { StorageNodeDeleteButton } from "../storage-node-delete-button";
import { StorageNodeEditForm } from "../storage-node-edit-form";

const servers = [{ id: "s1", name: "Tokyo", host: "10.0.0.1" }];

async function press(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe("storage node forms", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("keeps a new node as it was typed when it is refused", async () => {
    // React clears the fields of a form whose action has answered, a refusal included: the driver stayed
    // (it is kept in state) and everything typed under it was gone.
    mocks.post.mockRejectedValue(new Error("无法连接到 sftp.example.com:2200"));
    renderWithI18n(<StorageNodeCreateForm servers={servers} />);
    fireEvent.change(screen.getByLabelText("驱动"), { target: { value: "SFTP" } });
    fireEvent.change(screen.getByLabelText("存储节点名称"), { target: { value: "素材库" } });
    fireEvent.change(screen.getByLabelText("根目录"), { target: { value: "/data/media" } });
    // An SFTP node signs in with a bound server's credentials: the form does not submit without one.
    fireEvent.change(screen.getByLabelText("绑定服务器"), { target: { value: servers[0]!.id } });
    fireEvent.change(screen.getByLabelText(/远端主机/), { target: { value: "sftp.example.com" } });
    fireEvent.change(screen.getByLabelText("端口"), { target: { value: "2200" } });
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "deploy" } });
    await press("创建存储节点");

    expect(mocks.post).toHaveBeenCalledWith("/api/storage/nodes", expect.objectContaining({
      driver: "SFTP", serverId: "s1", name: "素材库", host: "sftp.example.com", port: "2200",
    }), { expectedTeamId: "customer" });
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(await screen.findByText("无法连接到 sftp.example.com:2200")).toBeInTheDocument();
    expect(screen.getByLabelText("存储节点名称")).toHaveValue("素材库");
    expect(screen.getByLabelText("根目录")).toHaveValue("/data/media");
    expect(screen.getByLabelText(/远端主机/)).toHaveValue("sftp.example.com");
    expect(screen.getByLabelText("端口")).toHaveValue(2200);
    expect(screen.getByLabelText("用户名")).toHaveValue("deploy");
  });

  it("preserves inherited SSH settings when renaming a server's storage node", async () => {
    mocks.patch.mockResolvedValue({});
    renderWithI18n(<StorageNodeEditForm servers={servers} node={{ id: "node-1", driver: "SFTP", name: "VPS", serverId: "s1", basePath: "/srv", port: null, username: null }} />);
    fireEvent.change(screen.getByLabelText("存储节点名称"), { target: { value: "Renamed" } });
    await press("保存修改");
    expect(mocks.patch).toHaveBeenCalledWith("/api/storage/nodes/node-1", expect.objectContaining({
      name: "Renamed", port: null, username: null, serverId: "s1",
    }), { expectedTeamId: "customer" });
  });

  it("keeps the edits of a node when they are refused", async () => {
    mocks.patch.mockRejectedValue(new Error("根路径不可写"));
    renderWithI18n(<StorageNodeEditForm servers={servers} node={{ id: "node-1", driver: "LOCAL", name: "本地", basePath: "/srv/files", isDefault: false }} />);
    fireEvent.change(screen.getByLabelText("根目录"), { target: { value: "/srv/new" } });
    await press("保存修改");

    expect(await screen.findByText("根路径不可写")).toBeInTheDocument();
    expect(screen.getByLabelText("根目录")).toHaveValue("/srv/new");
  });

  it.each([false, true])("sends an explicit isDefault = %s through the hidden checkbox and refreshes", async (checked) => {
    mocks.patch.mockResolvedValue({ success: "Updated" });
    const { container } = renderWithI18n(<StorageNodeEditForm servers={servers} node={{ id: "node-1", driver: "LOCAL", name: "本地", basePath: "/srv/files", isDefault: false }} />);
    if (checked) fireEvent.click(container.querySelector('input[type="checkbox"][name="isDefault"]')!);
    await press("保存修改");
    expect(mocks.patch).toHaveBeenCalledWith("/api/storage/nodes/node-1", expect.objectContaining({ isDefault: checked }), { expectedTeamId: "customer" });
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it("sends a nested WebDAV configuration and resets a successful create", async () => {
    mocks.post.mockResolvedValue({ success: "Created" });
    const { container } = renderWithI18n(<StorageNodeCreateForm servers={servers} />);
    const set = (name: string, value: string) => fireEvent.change(container.querySelector(`[name="${name}"]`)!, { target: { value } });
    set("driver", "WEBDAV");
    set("name", "DAV");
    set("basePath", "/");
    set("webdavUrl", "https://dav.example.com");
    set("webdavUsername", "alice");
    set("webdavPassword", "secret");
    await press("创建存储节点");
    expect(mocks.post).toHaveBeenCalledWith("/api/storage/nodes", expect.objectContaining({
      webdavConfig: { url: "https://dav.example.com", authType: "basic", username: "alice", password: "secret" },
    }), { expectedTeamId: "customer" });
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(screen.getByText("Created")).toBeInTheDocument();
    await press("再新增一个存储节点");
    expect(screen.getByLabelText("存储节点名称")).toHaveValue("");
    expect(screen.getByLabelText("驱动")).toHaveValue("LOCAL");
  });

  it("[r8 D2] after a success says only that, not the hints for the next node beside it", async () => {
    // The one server was bound to the node just made: the SFTP fields said "没有可绑定的服务器" under the success.
    mocks.post.mockResolvedValue({ success: "存储节点已创建。" });
    const { rerender } = renderWithI18n(<StorageNodeCreateForm servers={servers} />);
    fireEvent.change(screen.getByLabelText("驱动"), { target: { value: "SFTP" } });
    fireEvent.change(screen.getByLabelText("存储节点名称"), { target: { value: "素材库" } });
    fireEvent.change(screen.getByLabelText("根目录"), { target: { value: "/data" } });
    fireEvent.change(screen.getByLabelText("绑定服务器"), { target: { value: servers[0]!.id } });
    await press("创建存储节点");
    rerender(<StorageNodeCreateForm servers={[]} />);
    expect(screen.getByText("存储节点已创建。")).toBeInTheDocument();
    expect(screen.queryByTestId("sftp-no-servers")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("存储节点名称")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "创建存储节点" })).not.toBeInTheDocument();
  });

  it("keeps the unmount dialog on failure and closes it after a successful retry", async () => {
    mocks.delete.mockRejectedValueOnce(new Error("Still in use")).mockResolvedValueOnce({ success: "Removed" });
    renderWithI18n(<StorageNodeDeleteButton storageNodeId="node-1" nodeName="Storage" />, { locale: "en" });
    await press("Delete");
    await press("Remove storage node (keep files)");
    expect(await screen.findByText("Still in use")).toBeVisible();
    expect(mocks.refresh).not.toHaveBeenCalled();
    await press("Remove storage node (keep files)");
    expect(mocks.delete).toHaveBeenCalledWith("/api/storage/nodes/node-1", { expectedTeamId: "customer" });
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("requires confirmation of the unresolved write count before replacing the file Agent", async () => {
    const conflict = (confirmDigest: string) => new ApiError(409, {
      code: "FILE_AGENT_LOST_WRITES", message: "3 unresolved writes", details: { count: 3, confirmDigest },
    });
    mocks.post.mockRejectedValueOnce(conflict("a".repeat(64))).mockRejectedValueOnce(conflict("b".repeat(64)))
      .mockResolvedValueOnce({ token: "replacement" });
    renderWithI18n(<FileAgentPairing nodeId="node-1" />, { locale: "en" });
    await press("Pair or replace file Agent");
    await press("Generate pairing configuration");
    const confirmation = screen.getByRole("checkbox", { name: /stopped and disabled.*3 unresolved write fences/ });
    expect(confirmation).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Generate pairing configuration" })).toBeDisabled();
    fireEvent.click(confirmation);
    await press("Generate pairing configuration");
    expect(mocks.post).toHaveBeenLastCalledWith("/api/storage/nodes/node-1/pair", { fileAgentStopped: true, confirmDigest: "a".repeat(64) }, { expectedTeamId: "customer" });
    expect(confirmation).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Generate pairing configuration" })).toBeDisabled();
    fireEvent.click(confirmation);
    await press("Generate pairing configuration");
    expect(mocks.post).toHaveBeenLastCalledWith("/api/storage/nodes/node-1/pair", { fileAgentStopped: true, confirmDigest: "b".repeat(64) }, { expectedTeamId: "customer" });
    expect(await screen.findByText(/The pairing credential is shown this once/)).toBeVisible();
  });

  it("pairs the selected node and discards the configuration when closed", async () => {
    mocks.post.mockResolvedValue({ token: "one-time-token" });
    renderWithI18n(<FileAgentPairing nodeId="node-1" />, { locale: "en" });
    await press("Pair or replace file Agent");
    await press("Generate pairing configuration");
    expect(mocks.post).toHaveBeenCalledWith("/api/storage/nodes/node-1/pair", {}, { expectedTeamId: "customer" });
    expect(await screen.findByText(/The pairing credential is shown this once/)).toBeVisible();
    await press("Close configuration");
    await press("Pair or replace file Agent");
    expect(screen.queryByText(/The pairing credential is shown this once/)).not.toBeInTheDocument();
    expect(mocks.post).toHaveBeenCalledOnce();
  });
});
