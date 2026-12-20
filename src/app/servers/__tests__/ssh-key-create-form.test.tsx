import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", async (original) => ({
  ...await original<typeof import("@/lib/http/api-client")>(), api: { post },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { ApiError } from "@/lib/http/api-client";
import { SshKeyCreateForm } from "../ssh-key-create-form";
import { ServerCreateForm } from "../server-create-form";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

describe("SshKeyCreateForm", () => {
  it("returns to the same server draft with the first key selected for its chosen customer", async () => {
    const user = userEvent.setup();
    const sshKey = { id: "key-a", name: "deploy", fingerprint: "SHA256:example", teamId: "team-a", description: null };
    post.mockResolvedValueOnce({ success: "已保存", sshKey });
    renderWithI18n(<ServerCreateForm sshKeys={[]} targetCustomer={{ teamId: null, name: null,
      options: [{ id: "team-a", name: "A" }, { id: "team-b", name: "B" }] }} />);
    await user.selectOptions(document.querySelector('select[name="targetTeamId"]')!, "team-a");
    await user.type(screen.getByLabelText("节点名称"), "production");
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "ops" } });
    await user.click(screen.getByRole("button", { name: "SSH 密钥" }));
    await user.click(screen.getByRole("button", { name: "添加第一个 SSH 密钥" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.type(screen.getByLabelText("名称"), "deploy");
    await user.type(screen.getByLabelText("私钥"), "private");
    await user.click(screen.getByRole("button", { name: "添加 SSH 密钥" }));
    const keyForm = post.mock.calls[0]![1] as FormData;
    expect(keyForm.get("expectedTeamId")).toBe("");
    expect(keyForm.get("targetTeamId")).toBe("team-a");
    expect(await screen.findByRole("combobox", { name: "SSH 密钥" })).toHaveValue("key-a");
    expect(screen.getByLabelText("节点名称")).toHaveValue("production");
    expect(screen.getByLabelText("用户名")).toHaveValue("ops");
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.selectOptions(document.querySelector('select[name="targetTeamId"]')!, "team-b");
    expect(document.querySelector('option[value="key-a"]')).toBeNull();
  });

  it("returns from an untouched import and asks before discarding a partially typed key", async () => {
    const user = userEvent.setup();
    renderWithI18n(<ServerCreateForm sshKeys={[]} />);
    await user.click(screen.getByRole("button", { name: "SSH 密钥" }));
    const add = screen.getByRole("button", { name: "添加第一个 SSH 密钥" });
    await user.click(add);
    await user.click(screen.getByRole("button", { name: "返回添加 VPS" }));
    expect(add).toBeVisible();
    await user.click(add);
    await user.type(screen.getByLabelText("名称"), "partial");
    await user.click(screen.getByRole("button", { name: "返回添加 VPS" }));
    expect(screen.getByText("放弃未保存的更改？")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.getByLabelText("名称")).toHaveValue("partial");
  });

  it.each(["id_ed25519", "legacy.key", "key.der", "key.ppk"])("accepts %s and requires private text only without a file", async name => {
    render(<SshKeyCreateForm />);
    const input = screen.getByLabelText("serversPage.sshKeyCreate.fileUploadLabel") as HTMLInputElement;
    const privateKey = screen.getByLabelText("serversPage.sshKeyCreate.privateKeyLabel");
    expect(privateKey).toBeRequired();
    expect(input).not.toHaveAttribute("accept");
    await userEvent.upload(input, new File(["key"], name));
    expect(input.files?.[0]?.name).toBe(name);
    expect(privateKey).not.toBeRequired();
    fireEvent.change(input, { target: { files: [] } });
    expect(privateKey).toBeRequired();
  });
  it("keeps only the basic fields visible and one generic password collapsed", () => {
    render(<SshKeyCreateForm />);
    expect(document.querySelector("details")).not.toHaveAttribute("open");
    expect(document.querySelectorAll('input[type="password"]')).toHaveLength(1);
    expect(document.querySelector('[name="description"]')).toBeNull();
    expect(document.querySelector('[name="ppkPassphrase"]')).toBeNull();
  });
  it("keeps what was typed when the key is refused", async () => {
    // React clears the fields of a form whose action has answered, a refusal included: a name that was taken
    // cost the pasted private key and its passphrase.
    post.mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "SSH 密钥名称已存在", details: { scopeConflict: false } }));
    render(<SshKeyCreateForm />);
    const name = screen.getByLabelText("common.name");
    const privateKey = screen.getByLabelText("serversPage.sshKeyCreate.privateKeyLabel");
    const passphrase = document.querySelector('[name="passphrase"]') as HTMLInputElement;
    fireEvent.change(name, { target: { value: "prod" } });
    fireEvent.change(privateKey, { target: { value: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----" } });
    fireEvent.change(passphrase, { target: { value: "s3cret" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "serversPage.sshKeyCreate.title" }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(await screen.findByText("SSH 密钥名称已存在")).toBeInTheDocument();
    expect(name).toHaveValue("prod");
    expect(privateKey).toHaveValue("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----");
    expect(passphrase).toHaveValue("s3cret");
  });

  it("starts empty again once the key is saved", async () => {
    post.mockImplementation(async () => ({ success: "SSH 密钥已保存" }));
    render(<SshKeyCreateForm />);
    const name = screen.getByLabelText("common.name");
    fireEvent.change(name, { target: { value: "prod" } });
    fireEvent.change(screen.getByLabelText("serversPage.sshKeyCreate.privateKeyLabel"), { target: { value: "key" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "serversPage.sshKeyCreate.title" }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(await screen.findByText("SSH 密钥已保存")).toBeInTheDocument();
    expect(name).toHaveValue("");
  });
});
